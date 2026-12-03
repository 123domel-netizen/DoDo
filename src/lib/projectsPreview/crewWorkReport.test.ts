import { describe, expect, it } from "vitest";
import {
  buildCrewWorkReport,
  formatCrewWorkReportText,
  workReportPeriod,
} from "./crewWorkReport";
import type {
  CrewAttendance,
  CrewEquipmentLog,
  PreviewProject,
} from "./types";

function att(over: Partial<CrewAttendance> & Pick<CrewAttendance, "id">): CrewAttendance {
  return {
    orgId: "o",
    crewId: "crew-1",
    projectId: "p1",
    workDate: "2026-11-03",
    headcount: 1,
    laborHours: 8,
    workers: [],
    status: "confirmed",
    note: "",
    createdByUserId: null,
    confirmedByUserId: null,
    confirmedAt: null,
    ...over,
  };
}

const projects: PreviewProject[] = [
  {
    id: "p1",
    orgId: "o",
    number: "12",
    name: "Natex",
    adminUserId: "u",
    memberIds: ["u"],
    createdAt: "2026-01-01T00:00:00Z",
    status: "active",
  },
  {
    id: "p2",
    orgId: "o",
    number: "13",
    name: "Sandflex",
    adminUserId: "u",
    memberIds: ["u"],
    createdAt: "2026-01-01T00:00:00Z",
    status: "active",
  },
];

describe("workReportPeriod", () => {
  it("poprzedni i bieżący miesiąc, tydzień, 7/30 dni, zakres", () => {
    expect(workReportPeriod("2026-12-02", "thisMonth")).toEqual({
      start: "2026-12-01",
      end: "2026-12-31",
    });
    expect(workReportPeriod("2026-12-02", "prevMonth")).toEqual({
      start: "2026-11-01",
      end: "2026-11-30",
    });
    expect(workReportPeriod("2026-12-02", "thisWeek")).toEqual({
      start: "2026-11-30",
      end: "2026-12-06",
    });
    expect(workReportPeriod("2026-12-02", "last7")).toEqual({
      start: "2026-11-26",
      end: "2026-12-02",
    });
    expect(workReportPeriod("2026-12-02", "last30").start).toBe("2026-11-03");
    expect(
      workReportPeriod("2026-12-02", "custom", {
        start: "2026-11-10",
        end: "2026-11-05",
      }),
    ).toEqual({ start: "2026-11-05", end: "2026-11-10" });
  });
});

describe("buildCrewWorkReport", () => {
  it("sumuje RH, lokalizacje, osoby i sprzęt", () => {
    const attendance: CrewAttendance[] = [
      att({
        id: "a1",
        projectId: "p1",
        workDate: "2026-11-03",
        workers: [
          {
            id: "w1",
            startTime: "07:00",
            endTime: "15:00",
            label: "Patryk",
          },
          {
            id: "w2",
            startTime: "07:00",
            endTime: "15:00",
            label: "Ala",
          },
        ],
      }),
      att({
        id: "a2",
        projectId: "p2",
        workDate: "2026-11-04",
        workers: [
          {
            id: "w3",
            startTime: "07:00",
            endTime: "11:00",
            label: "Patryk",
          },
        ],
      }),
      att({
        id: "skip",
        crewId: "other",
        workDate: "2026-11-03",
        laborHours: 99,
        workers: [],
      }),
    ];
    const equipment: CrewEquipmentLog[] = [
      {
        id: "e1",
        attendanceId: "a1",
        equipmentKey: "koparka",
        equipmentLabel: "Koparka",
        quantity: 1,
        hours: 6,
      },
    ];

    const report = buildCrewWorkReport({
      crewId: "crew-1",
      start: "2026-11-01",
      end: "2026-11-30",
      attendance,
      equipment,
      projects,
    });

    expect(report.laborHours).toBe(20);
    expect(report.equipmentHours).toBe(6);
    expect(report.workDays).toBe(2);
    expect(report.personDays).toBe(3);
    expect(report.byLocation.map((r) => r.label)).toEqual(["#12 Natex", "#13 Sandflex"]);
    expect(report.byLocation[0]?.laborHours).toBe(16);
    expect(report.byLocation[0]?.equipmentHours).toBe(6);
    expect(report.byWorker.map((r) => r.label)).toEqual(["Patryk", "Ala"]);
    expect(report.byWorker[0]?.laborHours).toBe(12);
    expect(report.byWorkerLocation).toHaveLength(3);
    expect(report.byEquipment[0]).toMatchObject({ label: "Koparka", hours: 6, quantity: 1 });
    expect(formatCrewWorkReportText("Natex- BUD", report)).toContain("RH: 20");
    expect(formatCrewWorkReportText("Natex- BUD", report)).toContain("Patryk @ #13 Sandflex");
  });

  it("gdy brak rozpiski osób, wrzuca RH brygady łącznie", () => {
    const report = buildCrewWorkReport({
      crewId: "crew-1",
      start: "2026-11-01",
      end: "2026-11-30",
      attendance: [att({ id: "a1", laborHours: 16, headcount: 2, workers: [] })],
      equipment: [],
      projects,
    });
    expect(report.laborHours).toBe(16);
    expect(report.personDays).toBe(2);
    expect(report.byWorker[0]?.label).toBe("Brygada łącznie");
  });
});
