import { attendanceDaysForMode, shiftAttendanceFocus } from "./attendanceWindow";
import { addDaysIso, startOfWeekIso } from "./scheduleZoom";
import {
  projectLabel,
  type CrewAttendance,
  type CrewEquipmentLog,
  type PreviewProject,
} from "./types";
import { workerLaborHours } from "./workerShifts";

export type WorkReportPeriodPreset =
  | "thisMonth"
  | "prevMonth"
  | "thisWeek"
  | "last7"
  | "last30"
  | "custom";

export const WORK_REPORT_PRESETS: {
  id: WorkReportPeriodPreset;
  label: string;
}[] = [
  { id: "prevMonth", label: "Poprzedni miesiąc" },
  { id: "thisMonth", label: "Ten miesiąc" },
  { id: "thisWeek", label: "Ten tydzień" },
  { id: "last7", label: "7 dni" },
  { id: "last30", label: "30 dni" },
  { id: "custom", label: "Zakres" },
];

export type WorkReportHoursRow = {
  key: string;
  label: string;
  laborHours: number;
  equipmentHours: number;
  personDays: number;
  workDays: number;
};

export type WorkReportWorkerRow = {
  key: string;
  label: string;
  laborHours: number;
  workDays: number;
  absenceDays: number;
};

export type WorkReportWorkerLocationRow = {
  key: string;
  workerLabel: string;
  locationLabel: string;
  laborHours: number;
  workDays: number;
};

export type WorkReportEquipmentRow = {
  key: string;
  label: string;
  hours: number;
  quantity: number;
};

export type CrewWorkReport = {
  start: string;
  end: string;
  laborHours: number;
  equipmentHours: number;
  personDays: number;
  workDays: number;
  byLocation: WorkReportHoursRow[];
  byWorker: WorkReportWorkerRow[];
  byWorkerLocation: WorkReportWorkerLocationRow[];
  byEquipment: WorkReportEquipmentRow[];
  byEquipmentLocation: WorkReportHoursRow[];
};

function roundHours(n: number): number {
  return Math.round(n * 10) / 10;
}

function workerName(label: string | null | undefined): string {
  const t = (label ?? "").replace(/\s+/g, " ").trim();
  return t || "Bez nazwiska";
}

export function workReportPeriod(
  today: string,
  preset: WorkReportPeriodPreset,
  custom?: { start: string; end: string },
): { start: string; end: string } {
  if (preset === "custom" && custom?.start && custom?.end) {
    return custom.start <= custom.end
      ? { start: custom.start, end: custom.end }
      : { start: custom.end, end: custom.start };
  }
  if (preset === "thisMonth") {
    const m = attendanceDaysForMode(today, "month");
    return { start: m.start, end: m.end };
  }
  if (preset === "prevMonth") {
    const focus = shiftAttendanceFocus(today, "month", -1);
    const m = attendanceDaysForMode(focus, "month");
    return { start: m.start, end: m.end };
  }
  if (preset === "thisWeek") {
    const start = startOfWeekIso(today);
    return { start, end: addDaysIso(start, 6) };
  }
  if (preset === "last7") {
    return { start: addDaysIso(today, -6), end: today };
  }
  return { start: addDaysIso(today, -29), end: today };
}

export function buildCrewWorkReport(input: {
  crewId: string;
  start: string;
  end: string;
  attendance: CrewAttendance[];
  equipment: CrewEquipmentLog[];
  projects: PreviewProject[];
  projectIds?: string[] | "all";
}): CrewWorkReport {
  const projectFilter =
    input.projectIds && input.projectIds !== "all"
      ? new Set(input.projectIds)
      : null;
  const projectById = new Map(input.projects.map((p) => [p.id, p]));
  const locationName = (projectId: string) => {
    const p = projectById.get(projectId);
    return p ? projectLabel(p) : "Nieznana budowa";
  };

  const rows = input.attendance.filter((a) => {
    if (a.crewId !== input.crewId) return false;
    if (a.workDate < input.start || a.workDate > input.end) return false;
    if (projectFilter && !projectFilter.has(a.projectId)) return false;
    return true;
  });
  const attendanceIds = new Set(rows.map((a) => a.id));
  const logs = input.equipment.filter((e) => attendanceIds.has(e.attendanceId));
  const attendanceById = new Map(rows.map((a) => [a.id, a]));

  const workDates = new Set(rows.map((a) => a.workDate));
  let laborHours = 0;
  let personDays = 0;
  const byLocation = new Map<string, WorkReportHoursRow>();
  const byWorker = new Map<string, WorkReportWorkerRow & { dates: Set<string> }>();
  const byWorkerLocation = new Map<
    string,
    WorkReportWorkerLocationRow & { dates: Set<string> }
  >();

  const bumpLocation = (
    projectId: string,
    patch: { labor?: number; equipment?: number; personDays?: number },
  ) => {
    let row = byLocation.get(projectId);
    if (!row) {
      row = {
        key: projectId,
        label: locationName(projectId),
        laborHours: 0,
        equipmentHours: 0,
        personDays: 0,
        workDays: 0,
      };
      byLocation.set(projectId, row);
    }
    row.laborHours += patch.labor ?? 0;
    row.equipmentHours += patch.equipment ?? 0;
    row.personDays += patch.personDays ?? 0;
  };

  const locDates = new Map<string, Set<string>>();
  const noteLocDay = (projectId: string, date: string) => {
    let set = locDates.get(projectId);
    if (!set) {
      set = new Set();
      locDates.set(projectId, set);
    }
    set.add(date);
  };

  for (const a of rows) {
    noteLocDay(a.projectId, a.workDate);
    if (a.workers.length > 0) {
      personDays += a.workers.filter((w) => !w.absence).length;
      for (const w of a.workers) {
        const hours = workerLaborHours(w);
        laborHours += hours;
        bumpLocation(a.projectId, {
          labor: hours,
          personDays: w.absence ? 0 : 1,
        });
        const name = workerName(w.label);
        let worker = byWorker.get(name);
        if (!worker) {
          worker = {
            key: name,
            label: name,
            laborHours: 0,
            workDays: 0,
            absenceDays: 0,
            dates: new Set(),
          };
          byWorker.set(name, worker);
        }
        worker.laborHours += hours;
        if (w.absence) worker.absenceDays += 1;
        else worker.dates.add(a.workDate);

        const locKey = `${name}\t${a.projectId}`;
        let wl = byWorkerLocation.get(locKey);
        if (!wl) {
          wl = {
            key: locKey,
            workerLabel: name,
            locationLabel: locationName(a.projectId),
            laborHours: 0,
            workDays: 0,
            dates: new Set(),
          };
          byWorkerLocation.set(locKey, wl);
        }
        wl.laborHours += hours;
        if (!w.absence) wl.dates.add(a.workDate);
      }
    } else {
      laborHours += a.laborHours;
      personDays += a.headcount;
      bumpLocation(a.projectId, {
        labor: a.laborHours,
        personDays: a.headcount,
      });
      const name = "Brygada łącznie";
      let worker = byWorker.get(name);
      if (!worker) {
        worker = {
          key: name,
          label: name,
          laborHours: 0,
          workDays: 0,
          absenceDays: 0,
          dates: new Set(),
        };
        byWorker.set(name, worker);
      }
      worker.laborHours += a.laborHours;
      worker.dates.add(a.workDate);
      const locKey = `${name}\t${a.projectId}`;
      let wl = byWorkerLocation.get(locKey);
      if (!wl) {
        wl = {
          key: locKey,
          workerLabel: name,
          locationLabel: locationName(a.projectId),
          laborHours: 0,
          workDays: 0,
          dates: new Set(),
        };
        byWorkerLocation.set(locKey, wl);
      }
      wl.laborHours += a.laborHours;
      wl.dates.add(a.workDate);
    }
  }

  let equipmentHours = 0;
  const byEquipment = new Map<string, WorkReportEquipmentRow>();
  const byEquipmentLocation = new Map<string, WorkReportHoursRow>();
  const eqLocDates = new Map<string, Set<string>>();

  for (const log of logs) {
    equipmentHours += log.hours;
    const att = attendanceById.get(log.attendanceId);
    const eqKey = `${log.equipmentKey}\t${log.equipmentLabel}`;
    let eq = byEquipment.get(eqKey);
    if (!eq) {
      eq = {
        key: eqKey,
        label: log.equipmentLabel.trim() || log.equipmentKey,
        hours: 0,
        quantity: 0,
      };
      byEquipment.set(eqKey, eq);
    }
    eq.hours += log.hours;
    eq.quantity += log.quantity;

    if (!att) continue;
    bumpLocation(att.projectId, { equipment: log.hours });
    const locKey = `${eqKey}\t${att.projectId}`;
    let loc = byEquipmentLocation.get(locKey);
    if (!loc) {
      loc = {
        key: locKey,
        label: `${eq.label} · ${locationName(att.projectId)}`,
        laborHours: 0,
        equipmentHours: 0,
        personDays: 0,
        workDays: 0,
      };
      byEquipmentLocation.set(locKey, loc);
    }
    loc.equipmentHours += log.hours;
    let dset = eqLocDates.get(locKey);
    if (!dset) {
      dset = new Set();
      eqLocDates.set(locKey, dset);
    }
    dset.add(att.workDate);
  }

  for (const [id, row] of byLocation) {
    row.workDays = locDates.get(id)?.size ?? 0;
    row.laborHours = roundHours(row.laborHours);
    row.equipmentHours = roundHours(row.equipmentHours);
  }
  for (const [key, row] of byEquipmentLocation) {
    row.workDays = eqLocDates.get(key)?.size ?? 0;
    row.equipmentHours = roundHours(row.equipmentHours);
  }

  const sortHours = (
    a: { laborHours: number; label: string },
    b: { laborHours: number; label: string },
  ) => b.laborHours - a.laborHours || a.label.localeCompare(b.label, "pl");

  return {
    start: input.start,
    end: input.end,
    laborHours: roundHours(laborHours),
    equipmentHours: roundHours(equipmentHours),
    personDays,
    workDays: workDates.size,
    byLocation: [...byLocation.values()].sort(sortHours),
    byWorker: [...byWorker.values()]
      .map(({ dates, ...row }) => ({
        ...row,
        laborHours: roundHours(row.laborHours),
        workDays: dates.size,
      }))
      .sort((a, b) => b.laborHours - a.laborHours || a.label.localeCompare(b.label, "pl")),
    byWorkerLocation: [...byWorkerLocation.values()]
      .map(({ dates, ...row }) => ({
        ...row,
        laborHours: roundHours(row.laborHours),
        workDays: dates.size,
      }))
      .sort(
        (a, b) =>
          a.workerLabel.localeCompare(b.workerLabel, "pl") ||
          b.laborHours - a.laborHours,
      ),
    byEquipment: [...byEquipment.values()]
      .map((row) => ({ ...row, hours: roundHours(row.hours) }))
      .sort((a, b) => b.hours - a.hours || a.label.localeCompare(b.label, "pl")),
    byEquipmentLocation: [...byEquipmentLocation.values()].sort(
      (a, b) =>
        b.equipmentHours - a.equipmentHours || a.label.localeCompare(b.label, "pl"),
    ),
  };
}

export function formatHoursRh(n: number): string {
  if (!Number.isFinite(n)) return "0";
  return Number.isInteger(n) ? String(n) : n.toFixed(1).replace(/\.0$/, "");
}

export function formatPlRange(start: string, end: string): string {
  const fmt = (iso: string) => {
    const [y, m, d] = iso.split("-");
    return `${d}.${m}.${y}`;
  };
  return start === end ? fmt(start) : `${fmt(start)} – ${fmt(end)}`;
}

export function formatCrewWorkReportText(
  crewLabel: string,
  report: CrewWorkReport,
): string {
  const lines = [
    `${crewLabel} · ${formatPlRange(report.start, report.end)}`,
    `RH: ${formatHoursRh(report.laborHours)} · sprzęt: ${formatHoursRh(report.equipmentHours)} h · dni: ${report.workDays} · osobodni: ${report.personDays}`,
    "",
    "Lokalizacje",
  ];
  for (const row of report.byLocation) {
    lines.push(
      `  ${row.label}: ${formatHoursRh(row.laborHours)} RH, sprzęt ${formatHoursRh(row.equipmentHours)} h, ${row.workDays} dni`,
    );
  }
  lines.push("", "Pracownicy");
  for (const row of report.byWorker) {
    lines.push(
      `  ${row.label}: ${formatHoursRh(row.laborHours)} RH, ${row.workDays} dni${
        row.absenceDays ? `, nieobecności ${row.absenceDays}` : ""
      }`,
    );
  }
  lines.push("", "Pracownicy × lokalizacja");
  for (const row of report.byWorkerLocation) {
    lines.push(
      `  ${row.workerLabel} @ ${row.locationLabel}: ${formatHoursRh(row.laborHours)} RH, ${row.workDays} dni`,
    );
  }
  if (report.byEquipment.length) {
    lines.push("", "Sprzęt");
    for (const row of report.byEquipment) {
      lines.push(`  ${row.label}: ${formatHoursRh(row.hours)} h (${row.quantity} szt.)`);
    }
    lines.push("", "Sprzęt × lokalizacja");
    for (const row of report.byEquipmentLocation) {
      lines.push(`  ${row.label}: ${formatHoursRh(row.equipmentHours)} h`);
    }
  }
  return lines.join("\n");
}
