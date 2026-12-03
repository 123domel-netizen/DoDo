import { describe, expect, it } from "vitest";
import { itemVisual } from "@/lib/itemVisual";
import type { Item } from "@/types";

function item(partial: Partial<Item>): Item {
  return {
    id: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
    type: "event",
    title: "A",
    description: "",
    start: "2026-06-15T10:00:00.000Z",
    end: "2026-06-15T11:00:00.000Z",
    allDay: false,
    groupId: null,
    showInCalendar: true,
    showInTodo: false,
    done: false,
    hasDueDate: true,
    checklist: [],
    participants: [],
    attachments: [],
    reminders: [],
    createdAt: "2026-06-01T00:00:00.000Z",
    updatedAt: "2026-06-01T00:00:00.000Z",
    ...partial,
  };
}

describe("itemVisual google origin", () => {
  it("wydarzenie z Google ma opacity 0.72", () => {
    expect(itemVisual(item({ googleOrigin: "google" }), {}).opacity).toBe(0.72);
  });

  it("wydarzenie DoDo i brak pola zostają na 1", () => {
    expect(itemVisual(item({ googleOrigin: "dodo" }), {}).opacity).toBe(1);
    expect(itemVisual(item({}), {}).opacity).toBe(1);
  });

  it("wykonane zostaje na 0.5", () => {
    expect(itemVisual(item({ done: true, googleOrigin: "google" }), {}).opacity).toBe(0.5);
    expect(itemVisual(item({ done: true }), {}).opacity).toBe(0.5);
  });
});
