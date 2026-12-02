import { useMemo, useState, type ReactNode } from "react";
import { ClipboardList, Copy, Wrench, X } from "lucide-react";
import { createPortal } from "react-dom";
import { IsoDateInput } from "@/components/projectsPreview/IsoDateInput";
import {
  WORK_REPORT_PRESETS,
  buildCrewWorkReport,
  formatCrewWorkReportText,
  formatHoursRh,
  formatPlRange,
  workReportPeriod,
  type WorkReportPeriodPreset,
} from "@/lib/projectsPreview/crewWorkReport";
import { todayIso } from "@/lib/projectsPreview/projectMetrics";
import type {
  CrewAttendance,
  CrewEquipmentLog,
  PreviewProject,
} from "@/lib/projectsPreview/types";

interface CrewWorkReportSheetProps {
  crewId: string;
  crewLabel: string;
  company?: string;
  initialStart: string;
  initialEnd: string;
  attendance: CrewAttendance[];
  equipment: CrewEquipmentLog[];
  projects: PreviewProject[];
  projectIds?: string[] | "all";
  onClose: () => void;
}

function Stat({ label, value, hint }: { label: string; value: string; hint?: string }) {
  return (
    <div className="rounded-lg border border-line bg-surface-raised/50 px-2.5 py-2">
      <div className="text-[10px] uppercase tracking-wide text-ink-faint">{label}</div>
      <div className="mt-0.5 text-[16px] font-semibold tabular-nums text-ink">{value}</div>
      {hint ? <div className="text-[10px] text-ink-faint">{hint}</div> : null}
    </div>
  );
}

export function CrewWorkReportSheet({
  crewId,
  crewLabel,
  company,
  initialStart,
  initialEnd,
  attendance,
  equipment,
  projects,
  projectIds = "all",
  onClose,
}: CrewWorkReportSheetProps) {
  const today = todayIso();
  const [preset, setPreset] = useState<WorkReportPeriodPreset>("custom");
  const [start, setStart] = useState(initialStart);
  const [end, setEnd] = useState(initialEnd);
  const [copied, setCopied] = useState(false);

  const applyPreset = (next: WorkReportPeriodPreset) => {
    setPreset(next);
    if (next === "custom") return;
    const range = workReportPeriod(today, next);
    setStart(range.start);
    setEnd(range.end);
  };

  const report = useMemo(
    () =>
      buildCrewWorkReport({
        crewId,
        start,
        end,
        attendance,
        equipment,
        projects,
        projectIds,
      }),
    [crewId, start, end, attendance, equipment, projects, projectIds],
  );

  const copy = async () => {
    const text = formatCrewWorkReportText(crewLabel, report);
    try {
      await navigator.clipboard.writeText(text);
      setCopied(true);
      window.setTimeout(() => setCopied(false), 1600);
    } catch {
      /* ignore */
    }
  };

  return createPortal(
    <div className="fixed inset-0 z-[9200] flex items-end justify-center bg-black/50 sm:items-center sm:px-4">
      <button
        type="button"
        className="absolute inset-0"
        aria-label="Zamknij"
        onClick={onClose}
      />
      <div className="relative z-10 max-h-[92vh] w-full overflow-y-auto thin-scrollbar rounded-t-2xl border border-line bg-surface-overlay p-4 shadow-pop sm:max-w-3xl sm:rounded-2xl">
        <div className="mb-3 flex items-start justify-between gap-2">
          <div className="min-w-0">
            <h3 className="flex items-center gap-1.5 text-sm font-semibold text-ink">
              <ClipboardList size={14} className="shrink-0 text-accent" />
              Raport czasu pracy
            </h3>
            <div className="mt-0.5 truncate text-[13px] font-semibold text-ink">{crewLabel}</div>
            {company ? (
              <div className="truncate text-[11px] text-ink-faint">{company}</div>
            ) : null}
            <div className="text-[11px] text-ink-faint">{formatPlRange(start, end)}</div>
          </div>
          <div className="flex shrink-0 items-center gap-1">
            <button
              type="button"
              onClick={() => void copy()}
              className="inline-flex items-center gap-1 rounded-md border border-line px-2 py-1 text-[11px] text-ink hover:border-line-strong"
            >
              <Copy size={12} />
              {copied ? "Skopiowano" : "Kopiuj"}
            </button>
            <button
              type="button"
              onClick={onClose}
              className="rounded p-1 text-ink-faint hover:text-ink"
              aria-label="Zamknij"
            >
              <X size={18} />
            </button>
          </div>
        </div>

        <div className="mb-3 flex flex-wrap gap-1">
          {WORK_REPORT_PRESETS.map((p) => {
            const active = preset === p.id;
            return (
              <button
                key={p.id}
                type="button"
                onClick={() => applyPreset(p.id)}
                className={`rounded-full px-2 py-0.5 text-[11px] ${
                  active
                    ? "bg-accent text-white"
                    : "border border-line text-ink-light hover:border-line-strong"
                }`}
              >
                {p.label}
              </button>
            );
          })}
        </div>

        <div className="mb-3 grid grid-cols-2 gap-2 sm:grid-cols-4">
          <label className="col-span-1 text-[11px] text-ink-faint">
            Od
            <div className="mt-0.5">
              <IsoDateInput
                value={start}
                onChange={(iso) => {
                  setPreset("custom");
                  setStart(iso);
                }}
              />
            </div>
          </label>
          <label className="col-span-1 text-[11px] text-ink-faint">
            Do
            <div className="mt-0.5">
              <IsoDateInput
                value={end}
                onChange={(iso) => {
                  setPreset("custom");
                  setEnd(iso);
                }}
              />
            </div>
          </label>
        </div>

        <div className="mb-4 grid grid-cols-2 gap-2 sm:grid-cols-4">
          <Stat label="RH osób" value={formatHoursRh(report.laborHours)} />
          <Stat
            label="Sprzęt"
            value={`${formatHoursRh(report.equipmentHours)} h`}
          />
          <Stat label="Dni z obecnością" value={String(report.workDays)} />
          <Stat label="Osobodni" value={String(report.personDays)} />
        </div>

        <Section title="Lokalizacje">
          {report.byLocation.length === 0 ? (
            <Empty />
          ) : (
            <table className="w-full text-left text-[12px]">
              <thead>
                <tr className="text-[10px] uppercase tracking-wide text-ink-faint">
                  <th className="py-1 font-medium">Budowa</th>
                  <th className="py-1 text-right font-medium">RH</th>
                  <th className="py-1 text-right font-medium">Sprzęt</th>
                  <th className="py-1 text-right font-medium">Dni</th>
                </tr>
              </thead>
              <tbody>
                {report.byLocation.map((row) => (
                  <tr key={row.key} className="border-t border-line/50">
                    <td className="py-1 pr-2">{row.label}</td>
                    <td className="py-1 text-right tabular-nums">
                      {formatHoursRh(row.laborHours)}
                    </td>
                    <td className="py-1 text-right tabular-nums text-ink-faint">
                      {formatHoursRh(row.equipmentHours)} h
                    </td>
                    <td className="py-1 text-right tabular-nums text-ink-faint">
                      {row.workDays}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          )}
        </Section>

        <Section title="Pracownicy">
          {report.byWorker.length === 0 ? (
            <Empty />
          ) : (
            <table className="w-full text-left text-[12px]">
              <thead>
                <tr className="text-[10px] uppercase tracking-wide text-ink-faint">
                  <th className="py-1 font-medium">Osoba</th>
                  <th className="py-1 text-right font-medium">RH</th>
                  <th className="py-1 text-right font-medium">Dni</th>
                  <th className="py-1 text-right font-medium">Nieobec.</th>
                </tr>
              </thead>
              <tbody>
                {report.byWorker.map((row) => (
                  <tr key={row.key} className="border-t border-line/50">
                    <td className="py-1 pr-2">{row.label}</td>
                    <td className="py-1 text-right tabular-nums">
                      {formatHoursRh(row.laborHours)}
                    </td>
                    <td className="py-1 text-right tabular-nums text-ink-faint">
                      {row.workDays}
                    </td>
                    <td className="py-1 text-right tabular-nums text-ink-faint">
                      {row.absenceDays || "—"}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          )}
        </Section>

        <Section title="Pracownicy × lokalizacja">
          {report.byWorkerLocation.length === 0 ? (
            <Empty />
          ) : (
            <table className="w-full text-left text-[12px]">
              <thead>
                <tr className="text-[10px] uppercase tracking-wide text-ink-faint">
                  <th className="py-1 font-medium">Osoba</th>
                  <th className="py-1 font-medium">Budowa</th>
                  <th className="py-1 text-right font-medium">RH</th>
                  <th className="py-1 text-right font-medium">Dni</th>
                </tr>
              </thead>
              <tbody>
                {report.byWorkerLocation.map((row) => (
                  <tr key={row.key} className="border-t border-line/50">
                    <td className="py-1 pr-2">{row.workerLabel}</td>
                    <td className="py-1 pr-2 text-ink-light">{row.locationLabel}</td>
                    <td className="py-1 text-right tabular-nums">
                      {formatHoursRh(row.laborHours)}
                    </td>
                    <td className="py-1 text-right tabular-nums text-ink-faint">
                      {row.workDays}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          )}
        </Section>

        <Section title="Sprzęt">
          {report.byEquipment.length === 0 ? (
            <Empty text="Brak wpisów sprzętu w okresie." />
          ) : (
            <>
              <table className="mb-3 w-full text-left text-[12px]">
                <thead>
                  <tr className="text-[10px] uppercase tracking-wide text-ink-faint">
                    <th className="py-1 font-medium">
                      <span className="inline-flex items-center gap-1">
                        <Wrench size={10} /> Maszyna
                      </span>
                    </th>
                    <th className="py-1 text-right font-medium">Godziny</th>
                    <th className="py-1 text-right font-medium">Szt.</th>
                  </tr>
                </thead>
                <tbody>
                  {report.byEquipment.map((row) => (
                    <tr key={row.key} className="border-t border-line/50">
                      <td className="py-1 pr-2">{row.label}</td>
                      <td className="py-1 text-right tabular-nums">
                        {formatHoursRh(row.hours)}
                      </td>
                      <td className="py-1 text-right tabular-nums text-ink-faint">
                        {row.quantity}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
              <div className="mb-1 text-[11px] font-medium text-ink-light">
                Sprzęt × lokalizacja
              </div>
              <table className="w-full text-left text-[12px]">
                <tbody>
                  {report.byEquipmentLocation.map((row) => (
                    <tr key={row.key} className="border-t border-line/50">
                      <td className="py-1 pr-2">{row.label}</td>
                      <td className="py-1 text-right tabular-nums">
                        {formatHoursRh(row.equipmentHours)} h
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </>
          )}
        </Section>
      </div>
    </div>,
    document.body,
  );
}

function Section({ title, children }: { title: string; children: ReactNode }) {
  return (
    <section className="mb-4">
      <h4 className="mb-1.5 text-[11px] font-semibold uppercase tracking-wide text-ink-faint">
        {title}
      </h4>
      {children}
    </section>
  );
}

function Empty({ text = "Brak danych w wybranym okresie." }: { text?: string }) {
  return <p className="text-[12px] text-ink-faint">{text}</p>;
}
