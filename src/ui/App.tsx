import { useEffect, useMemo, useRef, useState } from "preact/hooks";
import {
  buildPayroll,
  type Cell,
  type ColumnMapping,
  type CrewEntry,
  FIELD_LABELS,
  addDays,
  clearHours,
  crewToLines,
  emptyEntry,
  lastFour,
  formatHours,
  formatMoney,
  type Issue,
  missingRequired,
  parseRates,
  type ProjectHeader,
  proposeMapping,
  readTimecards,
  type Sheet,
  toSheet,
  validateHeader,
  shortDate,
  validatePayroll,
  workweek,
} from "../core";
import { renderPayrollCsv } from "../core/render/csv";
import { adConversion, noteDownload, track } from "./analytics";
import { CrewForm } from "./CrewForm";
import { download } from "./download";
import { HeaderForm } from "./HeaderForm";
import { IssueList } from "./IssueList";
import { MappingTable } from "./MappingTable";
import { PayrollPreview } from "./PayrollPreview";
import { Mark } from "./Mark";
import { downloadWorkbook } from "./excel";
import { readGrid, readPayrollWorkbook } from "./read-file";
import { load, save } from "./storage";
import { PRO_LINK, proConfigured, RECORDS_URL } from "../pro/config";
import { LeadForm } from "./LeadForm";
import { ProSave } from "./ProSave";
import { captureReturn, checkoutUrl, isUnlocked, MONTHLY_PRICE, type PlanKind, paywallOn, REPORT_PRICE } from "./paywall";

const EMPTY_HEADER: ProjectHeader = {
  contractorName: "",
  contractorAddress: "",
  role: "subcontractor",
  projectName: "",
  projectLocation: "",
  projectNumber: "",
  payrollNumber: "1",
  weekEnding: "",
  wageDeterminationNumber: "",
  isFinal: false,
};

const SAMPLE_HEADER: ProjectHeader = {
  contractorName: "Bayline Electric Inc.",
  contractorAddress: "1180 Harbor Way, Richmond, CA 94804",
  role: "subcontractor",
  projectName: "Pinole Valley HS Modernization",
  projectLocation: "Pinole, CA",
  projectNumber: "WCCUSD-2026-114",
  payrollNumber: "7",
  weekEnding: "2026-10-24",
  wageDeterminationNumber: "CA20260001",
  isFinal: false,
};

const OFFICIAL_FORM_URL = "https://www.dol.gov/agencies/whd/forms/wh347";

/** The Saturday that ends the most recent full or current workweek, in the user's own time zone. */
function lastSaturday(): string {
  const now = new Date();
  const local = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, "0")}-${String(now.getDate()).padStart(2, "0")}`;
  return addDays(local, -((now.getDay() + 1) % 7));
}

function hasTyping(crew: CrewEntry[]): boolean {
  return crew.some((e) => e.name.trim() !== "" || e.hours.some((h) => h.trim() !== ""));
}

/** Runs `fn` after the page has loaded, when the browser is idle. Returns a cancel function. */
function whenIdle(fn: () => void): () => void {
  let cancelled = false;
  let idleId: number | undefined;
  const run = () => {
    if (cancelled) return;
    if ("requestIdleCallback" in window) idleId = window.requestIdleCallback(() => !cancelled && fn(), { timeout: 4000 });
    else setTimeout(() => !cancelled && fn(), 1500);
  };
  if (document.readyState === "complete") run();
  else window.addEventListener("load", run, { once: true });
  return () => {
    cancelled = true;
    window.removeEventListener("load", run);
    if (idleId !== undefined) window.cancelIdleCallback(idleId);
  };
}

async function fetchBundledForm(): Promise<Uint8Array | null> {
  try {
    const res = await fetch(`${import.meta.env.BASE_URL}forms/wh347.pdf`);
    if (!res.ok || !(res.headers.get("content-type") ?? "").includes("pdf")) return null;
    return new Uint8Array(await res.arrayBuffer());
  } catch {
    return null;
  }
}

export function App() {
  const [header, setHeader] = useState<ProjectHeader>(() => load("header", EMPTY_HEADER));
  const [sheet, setSheet] = useState<Sheet | null>(null);
  const [fileName, setFileName] = useState("");
  const [fileError, setFileError] = useState("");
  const [mapping, setMapping] = useState<ColumnMapping>({});
  const [ratesText, setRatesText] = useState(() => load("rates", { text: "" }).text);
  const [officialForm, setOfficialForm] = useState<Uint8Array | null>(null);
  const [officialFormSource, setOfficialFormSource] = useState<"bundled" | "uploaded" | null>(null);
  const [busy, setBusy] = useState(false);
  const [downloaded, setDownloaded] = useState(false);
  // Paid download: the gate opens only when someone asks for the finished file.
  const [paywall, setPaywall] = useState<"pdf" | "csv" | null>(null);
  const [justPaid, setJustPaid] = useState<PlanKind | null>(null);
  useEffect(() => setJustPaid(captureReturn()), []);
  const [dragging, setDragging] = useState(false);
  const [isSample, setIsSample] = useState(false);
  const [typing, setTyping] = useState(false);
  const [crew, setCrew] = useState<CrewEntry[]>(() => {
    const saved = load<{ entries: CrewEntry[] }>("crew", { entries: [] }).entries;
    return saved.length > 0 ? saved : [emptyEntry()];
  });

  useEffect(() => save("header", header), [header]);
  // Only the last four digits of an ID are ever written to storage.
  useEffect(() => save("crew", { entries: crew.map((e) => ({ ...e, workerId: lastFour(e.workerId) })) }), [crew]);
  useEffect(() => save("rates", { text: ratesText }), [ratesText]);
  // Arriving from a sign-in link or from "Open in form" on the records page:
  // finish the sign-in, then reopen the form, which is still in this browser.
  useEffect(() => {
    const params = new URLSearchParams(window.location.search);
    const signingIn = params.has("code");
    if (!signingIn && !params.has("continue")) return;
    const reopen = () => {
      window.history.replaceState(null, "", window.location.pathname);
      if (params.has("continue")) startTyping("returning");
    };
    if (signingIn && proConfigured) {
      import("../pro/api")
        .then((api) => api.currentSession())
        .catch(() => null)
        .finally(reopen);
    } else reopen();
  }, []);

  // Arriving from a rate page ("Check your payroll against these rates"): load
  // that wage determination's rates and its number, then open the form.
  useEffect(() => {
    const wd = new URLSearchParams(window.location.search).get("wd")?.toUpperCase() ?? "";
    if (!/^[A-Z]{2}\d{8}$/.test(wd)) return;
    fetch(`${import.meta.env.BASE_URL}rates/wd/${wd}.txt`)
      .then((res) => (res.ok ? res.text() : Promise.reject(new Error(String(res.status)))))
      .then((text) => {
        setRatesText(text);
        setHeader((h) => ({ ...h, wageDeterminationNumber: wd }));
        track("Rates loaded", { wd, state: wd.slice(0, 2) });
      })
      .catch(() => track("Rates load failed", { wd }))
      .finally(() => {
        window.history.replaceState(null, "", window.location.pathname);
        startTyping("rates link");
      });
  }, []);

  // The blank DOL form (300 KB) and the PDF and Excel code are fetched once the
  // page has loaded and the browser is idle, so they don't compete with the first
  // screen. Fetching them early keeps the page working with the connection off,
  // which is also how a user can check nothing is uploaded.
  useEffect(() => {
    return whenIdle(() => {
      fetchBundledForm().then((bytes) => {
        if (bytes) {
          setOfficialForm(bytes);
          setOfficialFormSource("bundled");
        }
      });
      void import("../core/render/pdf");
      void import("read-excel-file/browser");
    });
  }, []);

  async function onFile(file: File | undefined, isSample = false) {
    if (!file) return;
    setFileError("");
    try {
      // An EasyWH347 workbook (the Excel template or a week saved from the form) goes straight into the form.
      const workbook = isSample ? null : await readPayrollWorkbook(file);
      if (workbook) {
        setHeader((h) => ({ ...h, ...workbook.header, weekEnding: workbook.header.weekEnding ?? (h.weekEnding || lastSaturday()) }));
        setCrew(workbook.crew.length > 0 ? workbook.crew : [emptyEntry()]);
        setSheet(null);
        setIsSample(false);
        setTyping(true);
        track("Excel imported", { workers: workbook.crew.length, from_form: typing });
        window.scrollTo({ top: 0 });
        return;
      }
      const grid: Cell[][] = await readGrid(file);
      const next = toSheet(grid);
      const saved = load<{ headers: string[]; mapping: ColumnMapping }>("mapping", { headers: [], mapping: {} });
      const sameLayout = saved.headers.join("\u0000") === next.headers.join("\u0000");
      setSheet(next);
      setFileName(file.name);
      const nextMapping = sameLayout ? saved.mapping : proposeMapping(next.headers);
      setMapping(nextMapping);
      setIsSample(isSample);
      track("File loaded", {
        sample: isSample,
        from_form: typing,
        type: file.name.toLowerCase().endsWith(".xlsx") ? "xlsx" : "csv",
        rows: next.rows.length,
        columns_matched: missingRequired(nextMapping).length === 0,
      });
    } catch (err) {
      track("File rejected");
      setSheet(null);
      setFileError(err instanceof Error ? err.message : String(err));
    }
  }

  async function loadSample() {
    const base = import.meta.env.BASE_URL;
    const [csv, wd] = await Promise.all([
      fetch(`${base}sample-timecards.csv`).then((r) => r.blob()),
      fetch(`${base}sample-wage-determination.txt`).then((r) => r.text()),
    ]);
    setHeader(SAMPLE_HEADER);
    setRatesText(wd);
    await onFile(new File([csv], "sample-timecards.csv", { type: "text/csv" }), true);
    window.scrollTo({ top: 0 });
  }

  function startTyping(how: "button" | "rates link" | "returning" = "button") {
    const returning = hasTyping(crew);
    setSheet(null);
    setFileError("");
    setIsSample(false);
    setTyping(true);
    if (!header.weekEnding) setHeader((h) => ({ ...h, weekEnding: lastSaturday() }));
    track("Form started", { returning });
    track(`Form start: ${how}`);
    window.scrollTo({ top: 0 });
  }

  /** Same crew and rates, hours cleared, the following week and the next payroll number. */
  function startNextWeek() {
    setCrew(clearHours(crew));
    setHeader((h) => ({
      ...h,
      weekEnding: h.weekEnding ? addDays(h.weekEnding, 7) : lastSaturday(),
      payrollNumber: /^\d+$/.test(h.payrollNumber.trim()) ? String(Number(h.payrollNumber) + 1) : h.payrollNumber,
      isFinal: false,
    }));
    track("Next week started", { workers: crew.filter((e) => e.name.trim()).length });
    window.scrollTo({ top: 0 });
  }

  function clearForm() {
    if (!window.confirm("Clear every worker from the form? The report header is kept.")) return;
    setCrew([emptyEntry()]);
  }

  async function onOfficialForm(file: File | undefined) {
    if (!file) return;
    setOfficialForm(new Uint8Array(await file.arrayBuffer()));
    setOfficialFormSource("uploaded");
  }

  // Accept a file dropped anywhere on the page. Without this, a drop that
  // misses the upload box makes the browser open the file and leave the site.
  useEffect(() => {
    let depth = 0;
    const hasFiles = (e: DragEvent) => Array.from(e.dataTransfer?.types ?? []).includes("Files");
    const onEnter = (e: DragEvent) => {
      if (!hasFiles(e)) return;
      e.preventDefault();
      depth += 1;
      setDragging(true);
    };
    const onOver = (e: DragEvent) => {
      if (hasFiles(e)) e.preventDefault();
    };
    const onLeave = (e: DragEvent) => {
      if (!hasFiles(e)) return;
      depth = Math.max(0, depth - 1);
      if (depth === 0) setDragging(false);
    };
    const onDrop = (e: DragEvent) => {
      if (!hasFiles(e)) return;
      e.preventDefault();
      depth = 0;
      setDragging(false);
      const file = e.dataTransfer?.files[0];
      if (!file) return;
      if (/\.pdf$/i.test(file.name)) void onOfficialForm(file);
      else void onFile(file);
    };
    window.addEventListener("dragenter", onEnter);
    window.addEventListener("dragover", onOver);
    window.addEventListener("dragleave", onLeave);
    window.addEventListener("drop", onDrop);
    return () => {
      window.removeEventListener("dragenter", onEnter);
      window.removeEventListener("dragover", onOver);
      window.removeEventListener("dragleave", onLeave);
      window.removeEventListener("drop", onDrop);
    };
  }, []);

  function onMapping(next: ColumnMapping) {
    setMapping(next);
    if (sheet) save("mapping", { headers: sheet.headers, mapping: next });
  }

  const missing = useMemo(() => missingRequired(mapping), [mapping]);

  // Most exports don't carry the week-ending date, so suggest the Saturday that closes the last day worked.
  useEffect(() => {
    if (!sheet || missing.length > 0 || header.weekEnding) return;
    const last = readTimecards(sheet, mapping)
      .lines.map((l) => l.date)
      .sort()
      .at(-1);
    if (!last) return;
    const weekday = new Date(`${last}T00:00:00Z`).getUTCDay();
    setHeader((h) => ({ ...h, weekEnding: addDays(last, (6 - weekday) % 7) }));
  }, [sheet, mapping, missing, header.weekEnding]);
  const rates = useMemo(() => parseRates(ratesText), [ratesText]);

  const weekDates = useMemo(() => (header.weekEnding ? workweek(header.weekEnding) : []), [header.weekEnding]);
  const source = sheet ? "file" : typing ? "typed" : null;

  const result = useMemo(() => {
    if (!header.weekEnding) return null;
    if (source === "typed") {
      const typed = crewToLines(crew, weekDates);
      const built = buildPayroll(header, typed.lines);
      const issues: Issue[] = [...validateHeader(header), ...typed.issues, ...built.issues, ...validatePayroll(built.payroll, rates)];
      return { payroll: built.payroll, issues };
    }
    if (!sheet || missing.length > 0) return null;
    const read = readTimecards(sheet, mapping);
    const built = buildPayroll(header, read.lines);
    const issues: Issue[] = [...validateHeader(header), ...read.issues, ...built.issues, ...validatePayroll(built.payroll, rates)];
    return { payroll: built.payroll, issues };
  }, [source, crew, weekDates, sheet, mapping, header, rates, missing]);

  const errors = result?.issues.filter((i) => i.level === "error").length ?? 0;

  // How far people get in the typed form, counted once per step per visit,
  // so drop-off shows up as the gap between steps.
  const reached = useRef(new Set<string>());
  useEffect(() => {
    if (source !== "typed") return;
    const rows = result?.payroll.rows.length ?? 0;
    const steps: [string, boolean][] = [
      ["typed details", [header.contractorName, header.contractorAddress, header.projectName, header.projectLocation, header.projectNumber].some((v) => v.trim() !== "")],
      ["started typing", hasTyping(crew)],
      ["header filled", validateHeader(header).every((i) => i.level !== "error")],
      ["first worker", rows > 0],
      ["ready to download", rows > 0 && errors === 0],
    ];
    for (const [step, done] of steps) {
      if (done && !reached.current.has(step)) {
        reached.current.add(step);
        track("Form progress", { step });
      }
    }
  }, [source, result, header, errors, crew]);
  const ready = result !== null && errors === 0 && result.payroll.rows.length > 0;
  // In the typed form the report details come after the crew. When they are the
  // only thing missing, the download button takes people to them instead of
  // sitting disabled.
  const headerErrors = validateHeader(header).filter((i) => i.level === "error").length;
  const needsDetails = source === "typed" && result !== null && result.payroll.rows.length > 0 && errors > 0 && errors === headerErrors;

  function goToDetails() {
    const details = document.getElementById("report-details");
    details?.scrollIntoView({ behavior: "smooth", block: "start" });
    const empty = [...(details?.querySelectorAll<HTMLInputElement>("input[type=text]") ?? [])].find((i) => i.value.trim() === "");
    window.setTimeout(() => empty?.focus({ preventScroll: true }), 400);
    track("Form progress", { step: "asked for details" });
  }
  const totals = result
    ? {
        workers: new Set(result.payroll.rows.map((r) => r.entryNumber)).size,
        hours: result.payroll.rows.reduce((sum, r) => sum + r.totalStraight + r.totalOvertime, 0),
        overtime: result.payroll.rows.reduce((sum, r) => sum + r.totalOvertime, 0),
        gross: result.payroll.rows.reduce((sum, r) => sum + r.grossThisProject, 0),
        net: result.payroll.rows.reduce((sum, r) => sum + (r.carriesWorkerTotals ? r.netPay : 0), 0),
      }
    : null;
  const baseName = `certified-payroll-${header.payrollNumber || "x"}-we-${header.weekEnding || "date"}`;

  /** True when the file may be downloaded; otherwise opens the payment panel. The sample is always free. */
  function mayDownload(format: "pdf" | "csv"): boolean {
    if (isSample || isUnlocked()) return true;
    setPaywall(format);
    track("Paywall shown", { format, workers: totals?.workers ?? 0 });
    return false;
  }

  function openCheckout(kind: PlanKind) {
    track("Checkout opened", { plan: kind, format: paywall ?? "pdf" });
    window.location.href = checkoutUrl(kind);
  }

  async function onDownloadPdf() {
    if (!result || !mayDownload("pdf")) return;
    setPaywall(null);
    setBusy(true);
    try {
      // pdf-lib is most of the bundle, so it loads only when someone downloads.
      const { renderPayrollPdf } = await import("../core/render/pdf");
      const bytes = await renderPayrollPdf(result.payroll, officialForm ?? (await fetchBundledForm()) ?? undefined);
      download(bytes, `${baseName}.pdf`, "application/pdf");
      setDownloaded(true);
      track("PDF downloaded", { sample: isSample, source: source ?? "file", workers: totals?.workers ?? 0 });
      if (!isSample) {
        adConversion();
        noteDownload();
      }
    } finally {
      setBusy(false);
    }
  }

  const status = !source
    ? ""
    : source === "file" && missing.length > 0
      ? `Match ${missing.length === 1 ? "the last required column" : `${missing.length} required columns`} to continue.`
      : !result
        ? "Add the week ending date."
        : result.payroll.rows.length === 0 && !result.issues.some((i) => i.code === "entry-incomplete")
          ? hasTyping(crew) && source === "typed"
            ? "Enter this week's hours."
            : "Enter a worker and their hours to start."
          : needsDetails
            ? `Hours and pay are worked out. Add the report details to download.`
            : errors > 0
              ? `${errors} ${errors === 1 ? "problem" : "problems"} to fix before you can download.`
              : `Ready to sign. Week ending ${shortDate(header.weekEnding)}, ${totals?.workers ?? 0} ${totals?.workers === 1 ? "worker" : "workers"}.`;

  return (
    <>
      <header class="top">
        <div class="top-inner">
          <a class="brand" href={import.meta.env.BASE_URL}>
            <Mark />
            <span>
              EasyWH347
              <small>Certified payroll for Davis-Bacon work</small>
            </span>
          </a>
          <nav>
            <a href="#how">How it works</a>
            <a href="#pricing">Pricing</a>
            <a href="#questions">Questions</a>
            <a href="mailto:support@easywh347.com">Contact</a>
            {proConfigured && <a href={RECORDS_URL}>Your records</a>}
          </nav>
        </div>
      </header>

      {!source ? (
        <main class="start" id="top">
          {justPaid && (
            <p class="paid-banner" role="status">
              <b>Payment received.</b> Open your payroll and press Download PDF.{" "}
              <button type="button" class="link" onClick={() => startTyping()}>
                Continue your payroll
              </button>
            </p>
          )}
          <h1>Your WH&#8209;347, ready to sign in minutes.</h1>
          <p class="lede">
            Type each worker's hours. Overtime, fringe and net pay are filled in and checked against your wage rates before you sign.{" "}
            {paywallOn ? `Free to fill in and check; ${REPORT_PRICE} to download the finished report.` : "Free, no account."}
          </p>

          <div class="start-actions">
            <button type="button" class="primary big" onClick={() => startTyping()}>
              {hasTyping(crew) ? "Continue your payroll" : "Start my WH\u2011347"}
            </button>
            <p class="import-line">
              or{" "}
              <label class="link">
                <input type="file" accept=".csv,.xlsx,.txt" onChange={(e) => onFile(e.currentTarget.files?.[0])} />
                import a payroll file
              </label>{" "}
              (Gusto, ADP, QuickBooks, Excel)
            </p>
          </div>
          {fileError && <p class="error-text">{fileError}</p>}

          <p class="assurances">Current DOL form (January 2025) · DOL's signing page included · Your payroll never leaves your computer</p>

          <figure class="proof">
            <img
              src={`${import.meta.env.BASE_URL}sample-report.webp`}
              width={1720}
              height={470}
              decoding="async"
              fetchpriority="high"
              alt="Page 1 of a finished certified payroll, overtime already split out"
            />
            <figcaption>
              What you download.{" "}
              <a
                href={`${import.meta.env.BASE_URL}sample-certified-payroll.pdf`}
                target="_blank"
                rel="noopener"
                onClick={() => track("Sample PDF opened")}
              >
                See the full sample PDF
              </a>{" "}
              or{" "}
              <button type="button" class="link" onClick={loadSample}>
                try it with a sample crew
              </button>
              .
            </figcaption>
          </figure>

          <p class="also">
            Only need the blank form?{" "}
            <a href={`${import.meta.env.BASE_URL}forms/wh347.pdf`} download="WH-347.pdf" onClick={() => track("Blank form downloaded")}>
              Download it
            </a>{" "}
            or use the <a href={`${import.meta.env.BASE_URL}certified-payroll-excel-template.html`}>Excel template</a>. Rather hand off
            payroll entirely?{" "}
            <a href={`${import.meta.env.BASE_URL}payroll.html`} onClick={() => track("Payroll cta", { where: "start" })}>
              Get early access
            </a>
            .
          </p>
        </main>
      ) : source === "typed" ? (
        <main class="bench">
          <div class="filebar">
            <span>
              <strong>Filling in the form</strong> <span class="muted">Saved in this browser as you type</span>
            </span>
            <label class="link">
              <input type="file" accept=".csv,.xlsx,.txt" onChange={(e) => onFile(e.currentTarget.files?.[0])} />
              Import a payroll file instead
            </label>
            <button
              type="button"
              class="link"
              onClick={() => {
                void downloadWorkbook(`${baseName}.xlsx`, header, crew, weekDates);
                track("Excel downloaded", { workers: crew.filter((e) => e.name.trim()).length });
              }}
            >
              Save this week as Excel
            </button>
            <button type="button" class="link" onClick={startNextWeek}>
              Start next week's payroll
            </button>
            <button type="button" class="link quiet" onClick={clearForm}>
              Clear the form
            </button>
          </div>
          {fileError && <p class="error-text">{fileError}</p>}

          <section class="crew-area">
            <div class="area-head">
              <h2 class="area-title">Workers this week</h2>
              <label class="week-pick">
                Week ending
                <input type="date" value={header.weekEnding} onInput={(e) => setHeader({ ...header, weekEnding: e.currentTarget.value })} />
              </label>
            </div>
            {weekDates.length === 0 ? (
              <p class="muted">Pick the Saturday that ends the week to enter hours.</p>
            ) : (
              <CrewForm
                crew={crew}
                header={header}
                weekDates={weekDates}
                onChange={setCrew}
                classifications={rates.map((r) => r.classification)}
              />
            )}
          </section>

          <section class="details" id="report-details">
            <h2 class="area-title">Report details</h2>
            <p class="side-note">Printed at the top of the form. Needed before you download, and remembered for next week.</p>
            <HeaderForm header={header} onChange={setHeader} hideWeekEnding />
            <details class="extra" open={ratesText.trim() !== ""}>
              <summary>Check pay against the wage determination</summary>
              <p>
                Paste the rates from your wage determination on SAM.gov (
                <a href={`${import.meta.env.BASE_URL}wage-determination.html`}>how to find it</a>). Each worker's base rate and fringe are
                checked against it.
              </p>
              <textarea
                rows={6}
                spellcheck={false}
                value={ratesText}
                placeholder={"ELECTRICIAN......................$ 48.10   21.30\nLABORER, GROUP 2.................$ 31.85   15.50"}
                onInput={(e) => setRatesText(e.currentTarget.value)}
              />
              {ratesText.trim() !== "" && (
                <p class="small muted">
                  Read {rates.length} {rates.length === 1 ? "classification" : "classifications"}:{" "}
                  {rates.map((r) => r.classification).join("; ")}
                </p>
              )}
            </details>
          </section>

          {result && totals && hasTyping(crew) && (
            <div class="typed-result">
              <h2 class="area-title">On the form</h2>
              <p class="summary">
                <span>
                  <b>{totals.workers}</b> {totals.workers === 1 ? "worker" : "workers"}
                </span>
                <span>
                  <b>{formatHours(totals.hours)}</b> hours
                  {totals.overtime > 0 && (
                    <>
                      , <b class="ot">{formatHours(totals.overtime)}</b> overtime
                    </>
                  )}
                </span>
                <span>
                  <b>${formatMoney(totals.gross)}</b> gross on this project
                </span>
                <span>
                  <b>${formatMoney(totals.net)}</b> net pay
                </span>
              </p>
              <IssueList issues={result.issues} />
              {result.payroll.rows.length > 0 && <PayrollPreview payroll={result.payroll} />}
            </div>
          )}
        </main>
      ) : sheet ? (
        <main class="bench">
          <div class="filebar">
            <span>
              <strong>{fileName}</strong> <span class="muted">{sheet.rows.length} rows</span>
            </span>
            <label class="link">
              <input type="file" accept=".csv,.xlsx,.txt" onChange={(e) => onFile(e.currentTarget.files?.[0])} />
              Use a different file
            </label>
            <button type="button" class="link" onClick={() => startTyping()}>
              Fill in the form by hand instead
            </button>
          </div>

          {fileError && <p class="error-text">{fileError}</p>}

          {missing.length > 0 && (
            <section class="columns-needed">
              <h2>Which columns hold this information?</h2>
              <p>We couldn't find: {missing.map((f) => FIELD_LABELS[f]).join(", ")}. Pick them below. We'll remember for next week.</p>
              <MappingTable headers={sheet.headers} mapping={mapping} onChange={onMapping} />
            </section>
          )}

          <div class="layout">
            <aside class="side">
              <h2>Report header</h2>
              <p class="side-note">Printed at the top of each page. Saved in this browser for next week.</p>
              <HeaderForm header={header} onChange={setHeader} />

              <details class="extra" open={ratesText.trim() !== ""}>
                <summary>Check pay against the wage determination</summary>
                <p>
                  Paste the rates from your wage determination on SAM.gov (
                  <a href={`${import.meta.env.BASE_URL}wage-determination.html`}>how to find it</a>). Each worker's base rate and fringe are
                  checked against it.
                </p>
                <textarea
                  rows={6}
                  spellcheck={false}
                  value={ratesText}
                  placeholder={"ELECTRICIAN......................$ 48.10   21.30\nLABORER, GROUP 2.................$ 31.85   15.50"}
                  onInput={(e) => setRatesText(e.currentTarget.value)}
                />
                {ratesText.trim() !== "" && (
                  <p class="small muted">
                    Read {rates.length} {rates.length === 1 ? "classification" : "classifications"}:{" "}
                    {rates.map((r) => r.classification).join("; ")}
                  </p>
                )}
              </details>

              {missing.length === 0 && (
                <details class="extra">
                  <summary>Column matching</summary>
                  <MappingTable headers={sheet.headers} mapping={mapping} onChange={onMapping} />
                </details>
              )}
            </aside>

            <section class="sheet-area">
              {!result && <p class="muted">The payroll appears here once the week ending date is set.</p>}
              {result && totals && (
                <>
                  <p class="summary">
                    <span>
                      <b>{totals.workers}</b> {totals.workers === 1 ? "worker" : "workers"}
                    </span>
                    <span>
                      <b>{formatHours(totals.hours)}</b> hours
                      {totals.overtime > 0 && (
                        <>
                          , <b class="ot">{formatHours(totals.overtime)}</b> overtime
                        </>
                      )}
                    </span>
                    <span>
                      <b>${formatMoney(totals.gross)}</b> gross on this project
                    </span>
                    <span>
                      <b>${formatMoney(totals.net)}</b> net pay
                    </span>
                  </p>
                  <IssueList issues={result.issues} />
                  {result.payroll.rows.length > 0 && <PayrollPreview payroll={result.payroll} />}
                </>
              )}
              {officialFormSource !== "bundled" && (
                <p class="small muted soc-note">
                  The signing page has to be the Department of Labor's own.{" "}
                  {officialFormSource === "uploaded" ? (
                    "Official WH-347 added."
                  ) : (
                    <>
                      Download WH-347 from <a href={OFFICIAL_FORM_URL}>dol.gov</a> and{" "}
                      <label class="link">
                        <input type="file" accept="application/pdf" onChange={(e) => onOfficialForm(e.currentTarget.files?.[0])} />
                        add it here
                      </label>
                      .
                    </>
                  )}
                </p>
              )}
            </section>
          </div>
        </main>
      ) : null}

      {source && (
        <div class="dock">
          {downloaded && proConfigured && !isSample && (
            <p class="dock-nudge">
              <b>Downloaded.</b> Keep this week on file? Pro saves every week by project for the three years the rules require, and next
              week starts filled in. $79 a month. Press "Save to my records".
              <button type="button" class="link quiet" onClick={() => setDownloaded(false)}>
                Dismiss
              </button>
            </p>
          )}
          {justPaid && (
            <p class="dock-nudge paid" role="status">
              <b>Payment received.</b>{" "}
              {justPaid === "monthly"
                ? "Every report downloads from this browser for the next month."
                : "This week's report is unlocked in this browser for 7 days."}{" "}
              {ready ? "Press Download PDF." : "Finish the form, then press Download PDF."}
              <button type="button" class="link quiet" onClick={() => setJustPaid(null)}>
                Dismiss
              </button>
            </p>
          )}
          {paywall && (
            <div class="paywall" role="dialog" aria-label="Download your report">
              <p class="paywall-head">
                <b>Your WH&#8209;347 is ready to download.</b> Filling it in and checking it is free; the finished{" "}
                {paywall === "csv" ? "file" : "PDF"} is paid.
              </p>
              <div class="paywall-options">
                <button type="button" class="primary" onClick={() => openCheckout("report")}>
                  {REPORT_PRICE} for this report
                </button>
                <button type="button" class="secondary" onClick={() => openCheckout("monthly")}>
                  {MONTHLY_PRICE} a month, every week
                </button>
              </div>
              <p class="paywall-fine">
                Card payment on Stripe. You come straight back here with your entries still filled in
                {source === "file" ? "; pick the payroll file again if you imported one" : ""}. The monthly plan cancels any time from your
                receipt.{" "}
                <button type="button" class="link quiet" onClick={() => setPaywall(null)}>
                  Not now
                </button>
              </p>
            </div>
          )}
          <div class="dock-inner">
            <p class={`dock-status${ready ? " ready" : ""}`}>{status}</p>
            {proConfigured && !isSample && (
              <ProSave
                header={header}
                crew={source === "typed" ? crew : null}
                ratesText={ratesText}
                payroll={result?.payroll ?? null}
                ready={ready}
              />
            )}
            <button
              type="button"
              class="link"
              disabled={!ready}
              onClick={() => {
                if (!result || !mayDownload("csv")) return;
                setPaywall(null);
                download(renderPayrollCsv(result.payroll), `${baseName}.csv`, "text/csv");
                track("CSV downloaded", { sample: isSample, source: source ?? "file" });
              }}
            >
              CSV
            </button>
            {needsDetails ? (
              <button type="button" class="primary" onClick={goToDetails}>
                Add report details
              </button>
            ) : (
              <button type="button" class="primary" disabled={!ready || busy} onClick={onDownloadPdf}>
                {busy ? "Preparing PDF" : "Download PDF"}
              </button>
            )}
          </div>
        </div>
      )}

      <section id="how" class="notes">
        <h2>How it works</h2>
        <dl>
          <dt>Nothing is uploaded</dt>
          <dd>
            What you type, and any payroll file you import, stays in this browser tab. Only the last four digits of each Social Security
            number are kept or printed. Your crew, report header and column matching are remembered in this browser, so next week you only
            enter the hours. Clear the form to remove them. The one exception is Pro: when you press "Save to my records", that week is
            stored in your account so you have it for the three years the rules require.
          </dd>
          <dt>Overtime</dt>
          <dd>
            Hours past 40 in the workweek become overtime at one and a half times the basic rate, counted in date order. If your export
            already splits out overtime, that split is used, and you're told if it leaves more than 40 straight-time hours.
          </dd>
          <dt>Two trades in one week</dt>
          <dd>
            The worker gets one row per classification under the same entry number. Weekly totals, deductions and net pay appear once.
          </dd>
          <dt>Fringe benefits</dt>
          <dd>
            Plan contributions go in column 6B. Fringe paid in cash goes in 6C and counts toward gross pay. Fringe on overtime hours is paid
            at the straight-time amount.
          </dd>
          <dt>Weekly deductions</dt>
          <dd>
            Most exports repeat the week's deductions on every daily row. Repeats are counted once. Values that differ between rows are
            added up, and you're asked to check them.
          </dd>
          <dt>The signing page</dt>
          <dd>
            The Statement of Compliance must use the Department of Labor's exact wording, so page 2 of your PDF is the official WH-347 page,
            not a copy.
          </dd>
          <dt>The rules it follows</dt>
          <dd>
            Weekly certified payrolls under the Davis-Bacon and Related Acts, 29 CFR 5.5(a)(3), and overtime under the Contract Work Hours
            and Safety Standards Act. Reports are due to the prime contractor or agency within seven days of the end of each pay week.
          </dd>
          <dt>What it doesn't do</dt>
          <dd>
            It doesn't file anything for you or replace the certifying official's review. California DIR (eCPR) and LCPtracker uploads are
            next.
          </dd>
        </dl>
      </section>

      <section id="pricing" class="band">
        <div class="band-inner">
          <h2>Pricing</h2>
          <p class="band-lede">
            {paywallOn
              ? `Fill in and check your payroll free. Pay when you download the finished report.`
              : "The report itself is free. Pay only if you want the weekly filing taken off your hands."}
          </p>
          <div class="plans">
            {paywallOn ? (
              <div class="plan">
                <h3>Per report</h3>
                <p class="price">
                  {REPORT_PRICE} <span>per weekly report</span>
                </p>
                <p class="plan-pitch">Or {MONTHLY_PRICE} a month for every week, any number of projects.</p>
                <ul>
                  <li>Fill in the form or import a payroll file free, as often as you like</li>
                  <li>Overtime, wage rate and SSN checks, free</li>
                  <li>Pay to download the finished PDF with DOL's signing page, plus CSV</li>
                  <li>Your crew remembered in this browser for next week</li>
                </ul>
                <button type="button" class="plan-action link" onClick={() => startTyping()}>
                  Fill in the form
                </button>
              </div>
            ) : (
              <div class="plan">
                <h3>Free</h3>
                <p class="price">$0</p>
                <ul>
                  <li>Fill in the form or import a payroll file, as often as you like</li>
                  <li>PDF with DOL's signing page, plus CSV</li>
                  <li>Overtime, wage rate and SSN checks</li>
                  <li>Your crew remembered in this browser for next week</li>
                </ul>
                <button type="button" class="plan-action link" onClick={() => startTyping()}>
                  Fill in the form
                </button>
              </div>
            )}
            <div class="plan">
              <h3>Pro</h3>
              <p class="price">
                $79 <span>per month, per company</span>
              </p>
              <p class="plan-pitch">Your 3 years of payroll records, ready if the agency asks.</p>
              <ul>
                <li>
                  Every week you file, saved by project, for the 3 years after the work ends that Davis-Bacon rules require you to keep them
                </li>
                <li>Pull any week back up for an agency, a prime or an auditor in a minute</li>
                <li>A whole project in one PDF when an agency, a prime or an auditor asks</li>
                <li>
                  Upload files for California DIR (eCPR) and New York DOL; LCPtracker and other portals built for your agency as you need
                  them
                </li>
                <li>Email support from a person</li>
                {paywallOn && <li>Every report downloads, with no per-report charge</li>}
              </ul>
              {proConfigured ? (
                <>
                  <a
                    class="plan-action"
                    href={PRO_LINK || RECORDS_URL}
                    onClick={() => track("Pro interest", { where: "pricing", direct: PRO_LINK ? "stripe" : "records" })}
                  >
                    Start Pro
                  </a>
                  <p class="plan-note">
                    Pay by card on Stripe, then sign in here with the same email. Billed monthly. Cancel any time from your records page or
                    by email: no more charges, and you keep Pro to the end of the month you paid for. After that, every week you saved stays
                    there to view and download.
                  </p>
                </>
              ) : (
                <>
                  <a
                    class="plan-action"
                    href="mailto:support@easywh347.com?subject=EasyWH347%20Pro%20early%20access"
                    onClick={() => track("Pro interest")}
                  >
                    Join the early list
                  </a>
                  <p class="plan-note">In development. Join the list and we'll email you when it opens.</p>
                </>
              )}
              <p class="plan-note">
                Paying for certified payroll software now?{" "}
                <a
                  href="mailto:support@easywh347.com?subject=Switching%20to%20EasyWH347%20Pro&body=Attached%20is%20a%20recent%20invoice%20from%20the%20certified%20payroll%20software%20I%20use%20now."
                  onClick={() => track("Switch offer", { source: "pricing" })}
                >
                  Send us a recent invoice
                </a>{" "}
                and Pro is free for your first 12 months.
              </p>
            </div>
            <div class="plan">
              <h3>Done for you</h3>
              <p class="price">
                $199 <span>per month, per project</span>
              </p>
              <ul>
                <li>Send us your payroll export each week</li>
                <li>We prepare the certified payroll and enter it into the agency's portal</li>
                <li>You review and sign</li>
              </ul>
              {proConfigured ? (
                <LeadForm />
              ) : (
                <a
                  class="plan-action"
                  href="mailto:support@easywh347.com?subject=Done-for-you%20certified%20payroll"
                  onClick={() => track("Done for you interest")}
                >
                  Talk to us
                </a>
              )}
            </div>
          </div>
          <p class="who">
            EasyWH347 is an independent product, not a government site. Email{" "}
            <a href="mailto:support@easywh347.com">support@easywh347.com</a> and the person who builds it answers, usually the same day.
          </p>
        </div>
      </section>

      <section id="questions" class="notes">
        <h2>Questions</h2>
        <dl>
          <dt>How is this different from DOL's fillable WH-347?</dt>
          <dd>
            {paywallOn
              ? `DOL's form is free; here, filling in and checking is free and the finished report is ${REPORT_PRICE}. Both follow the same form and work out the pay for you.`
              : "Both are free, follow the same form and work out the pay for you."}{" "}
            Here, pay can also be checked against your wage determination, your crew is still filled in next week, and if you run payroll in
            Gusto, ADP, QuickBooks or a spreadsheet, you can import the export instead of typing.{" "}
            <a href={`${import.meta.env.BASE_URL}dol-fillable-wh347-vs-easywh347.html`}>See them side by side</a>.
          </dd>
          <dt>Which payroll systems work?</dt>
          <dd>
            Any that can export a CSV or Excel file with one row per worker per day: Gusto, ADP, Paychex, QuickBooks, Sage, or a timesheet
            you keep yourself. Columns are matched automatically and you can adjust them once.
          </dd>
          <dt>How long do I have to keep certified payrolls?</dt>
          <dd>
            Three years after all the work on the prime contract is finished, together with the time records, pay records and workers'
            contact details behind them. The contracting agency or the Department of Labor can ask for them at any point in that period,
            with or without an investigation. Without Pro only the current week stays in your browser, so keep each PDF and CSV you
            download; Pro keeps every week for you.
          </dd>
          <dt>Is the older WH-347 still accepted?</dt>
          <dd>
            WH-347 is an optional DOL form; what's required is the weekly payroll information and a signed Statement of Compliance. Some
            agencies and primes now ask for the January 2025 layout, which is what this produces. If in doubt, ask whoever receives your
            payrolls.
          </dd>
          <dt>Do you file it for me?</dt>
          <dd>
            Not on the per-report or Pro plans: you download the PDF, sign it and send it as usual. The Done for you plan covers the weekly
            filing, including LCPtracker and agency portals.
          </dd>
          <dt>Who sees my workers' information?</dt>
          <dd>
            No one. The file is processed in your browser and isn't uploaded. See the{" "}
            <a href={`${import.meta.env.BASE_URL}privacy.html`}>privacy page</a> for exactly what is and isn't stored.
          </dd>
        </dl>
      </section>

      {dragging && (
        <div class="drop-overlay" aria-hidden="true">
          <p>{sheet ? `Drop to replace ${fileName}` : "Drop your payroll export to import it"}</p>
        </div>
      )}

      <footer class="foot">
        <div class="foot-links">
          <a href={`${import.meta.env.BASE_URL}privacy.html`}>Privacy</a>
          <a href={`${import.meta.env.BASE_URL}terms.html`}>Terms</a>
          <a href={`${import.meta.env.BASE_URL}certified-payroll-excel-template.html`}>Excel template</a>
          <a href={`${import.meta.env.BASE_URL}payroll.html`}>Payroll (early access)</a>
          <a href={`${import.meta.env.BASE_URL}primes.html`}>For prime contractors</a>
          <a href={`${import.meta.env.BASE_URL}dol-fillable-wh347-vs-easywh347.html`}>vs DOL's fillable form</a>
          <a href={`${import.meta.env.BASE_URL}lcptracker-vs-easywh347.html`}>vs LCPtracker</a>
          <a href={`${import.meta.env.BASE_URL}rates/`}>Prevailing wage rates by county</a>
          <a href={`${import.meta.env.BASE_URL}wage-determination.html`}>Finding your wage determination</a>
          <a href={`${import.meta.env.BASE_URL}lcptracker-payroll.html`}>Entering payroll in LCPtracker</a>
          <a href={`${import.meta.env.BASE_URL}ny-certified-payroll.html`}>New York certified payroll portal</a>
          <a href={`${import.meta.env.BASE_URL}nj-wage-hub-certified-payroll.html`}>NJ Wage Hub</a>
          <a href={`${import.meta.env.BASE_URL}illinois-certified-payroll.html`}>Illinois certified payroll</a>
          <a href="mailto:support@easywh347.com">support@easywh347.com</a>
        </div>
        <p>
          EasyWH347 is an independent tool and is not affiliated with the U.S. Department of Labor. It prepares a report for you to review;
          the contractor signing the payroll is responsible for its accuracy. Last updated November 2026.
        </p>
      </footer>
    </>
  );
}
