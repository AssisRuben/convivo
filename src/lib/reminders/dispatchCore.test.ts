import { describe, expect, it } from "vitest";
import { ROUTINE_REMINDER_CATCHUP_MINUTES, isRoutineReminderDue, localClock } from "@/lib/reminders/dispatchCore";

describe("isRoutineReminderDue", () => {
  const at = (h: number, m: number) => h * 60 + m;

  it("não manda antes do horário", () => {
    expect(isRoutineReminderDue(at(8, 0), at(7, 59))).toBe(false);
    expect(isRoutineReminderDue(at(8, 0), at(7, 55))).toBe(false);
  });

  it("manda no minuto do horário", () => {
    expect(isRoutineReminderDue(at(8, 0), at(8, 0))).toBe(true);
  });

  it("rodada atrasada ainda manda, até o limite de recuperação", () => {
    expect(isRoutineReminderDue(at(8, 0), at(8, 12))).toBe(true);
    expect(isRoutineReminderDue(at(8, 0), at(8, 0) + ROUTINE_REMINDER_CATCHUP_MINUTES)).toBe(true);
    expect(isRoutineReminderDue(at(8, 0), at(8, 0) + ROUTINE_REMINDER_CATCHUP_MINUTES + 1)).toBe(false);
  });
});

describe("localClock", () => {
  it("16:15 UTC é 13:15 em Brasília", () => {
    const { minutes } = localClock(new Date(Date.UTC(2026, 8, 18, 16, 15)));
    expect(minutes).toBe(13 * 60 + 15);
  });

  it("02:00 UTC ainda é o dia anterior em Brasília (dia da semana acompanha)", () => {
    // 2026-09-18 é sexta (5); 02:00 UTC = 23:00 de quinta (4) em Brasília
    const { minutes, weekday } = localClock(new Date(Date.UTC(2026, 8, 18, 2, 0)));
    expect(minutes).toBe(23 * 60);
    expect(weekday).toBe(4);
  });

  it("11:00 UTC é 08:00 em Brasília (horário do lembrete diário)", () => {
    expect(localClock(new Date(Date.UTC(2026, 8, 18, 11, 0))).minutes).toBe(8 * 60);
  });
});
