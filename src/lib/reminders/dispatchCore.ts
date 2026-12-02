import { prisma } from "@/lib/prisma";
import { todayDate } from "@/lib/timeline/format";
import { zonedParts } from "@/lib/timeZone";
import { shouldAlertMissedDose } from "@/lib/care/caregiverRules";
import { sendPushToUser, type PushTokenInfo } from "@/lib/push/expoPush";
import { routineReminderContent } from "@/lib/reminders/reminderText";
import { reminderActionCategory } from "@/lib/reminders/localRemindersCore";
import {
  estimateRunOutDate,
  daysBetween,
  supplyCoversTreatment,
  treatmentProgress,
  medicationStart,
  stockBase,
} from "@/lib/medications/medicationCore";
import { trackingDaysOfWeek } from "@/lib/medications/doseSchedule";
import { dueTipIndexes } from "@/lib/goals/goalCore";
import { pickTipForIndex } from "@/lib/goals/goalTips";
import { isNextChapterAvailable as isNextWisdomChapterAvailable } from "@/lib/wisdom/wisdomCore";
import { isNextChapterAvailable as isNextFaithChapterAvailable } from "@/lib/faith/faithCore";
import { getReadingChapterCount } from "@/lib/reading/readingContent";

// Pílulas/Gotas de Fé (08:00): janela em volta do horário, como sempre foi.
const REMINDER_TOLERANCE_MINUTES = 5;

// Lembrete de rotina pelo servidor: nunca ANTES do horário, e se a rodada
// atrasar (deploy reiniciando o servidor, banco lento) ainda sai até este
// tanto depois — antes era ±5 min, e uma rodada que atrasasse mais que
// isso perdia o lembrete do dia de vez.
export const ROUTINE_REMINDER_CATCHUP_MINUTES = 30;

/** Hora de mandar o lembrete de rotina pelo servidor? Pura. */
export function isRoutineReminderDue(itemMinutes: number, nowMinutes: number): boolean {
  const late = nowMinutes - itemMinutes;
  return late >= 0 && late <= ROUTINE_REMINDER_CATCHUP_MINUTES;
}

// Horários (timeOfDay) são no relógio local da pessoa, mas o servidor roda
// em UTC — getHours()/getDay() direto comparavam com a hora UTC (um
// lembrete das 13:15 disparava às 10:15). localClock usa o fuso do celular
// da requisição (lib/timeZone.ts); no cron, que não vem de um celular, cai
// no fuso de Brasília.
export function localClock(date: Date): { minutes: number; weekday: number } {
  const { hour, minute, weekday } = zonedParts(date);
  return { minutes: hour * 60 + minute, weekday };
}

function minutesSinceMidnight(date: Date): number {
  return localClock(date).minutes;
}

/** O aparelho já agendou sozinho os lembretes de `today`? */
export function coveredByLocalReminders(token: PushTokenInfo, today: Date): boolean {
  return (
    token.capabilities.includes("local-reminders-v1") &&
    token.localRemindersUntil !== null &&
    token.localRemindersUntil.getTime() >= today.getTime()
  );
}

function parseTimeOfDay(value: string): number {
  const [h, m] = value.split(":").map(Number);
  return h * 60 + m;
}

/**
 * Lembretes de rotina (qualquer categoria, não só medicamento) cujo
 * horário bate com agora — idempotente via CareReminderDispatch
 * (@@unique([itemId, date])), então rodar de novo no mesmo dia não
 * duplica envio.
 */
export async function dispatchDueRoutineReminders(now: Date = new Date()): Promise<number> {
  const today = todayDate();
  const { minutes: nowMinutes, weekday } = localClock(now);

  const items = await prisma.careChecklistItem.findMany({
    where: { active: true, timeOfDay: { not: null } },
    include: {
      reminderDispatches: { where: { date: today } },
      completions: { where: { date: today } },
      medicationTracking: { select: { purchaseDate: true, startDate: true, treatmentDays: true } },
    },
  });

  let sent = 0;
  for (const item of items) {
    if (item.reminderDispatches.length > 0) continue;
    // Tratamento com prazo (ex.: antibiótico de 7 dias) que já terminou —
    // para de lembrar sozinho, sem a pessoa precisar apagar a ficha.
    const tracking = item.medicationTracking;
    if (tracking && treatmentProgress(medicationStart(tracking), tracking.treatmentDays, today)?.ended) {
      continue;
    }
    // Já marcado como feito hoje (ver toggleComplete em (tabs)/rotina.tsx)
    // — lembrete existe pra não deixar esquecer, não faz sentido avisar de
    // novo depois que a pessoa já confirmou que fez.
    if (item.completions.length > 0) continue;
    if (item.daysOfWeek.length > 0 && !item.daysOfWeek.includes(weekday)) continue;
    if (!item.timeOfDay) continue;

    if (!isRoutineReminderDue(parseTimeOfDay(item.timeOfDay), nowMinutes)) continue;

    try {
      // Registra ANTES de enviar: se duas rodadas do cron se sobrepõem, a
      // chave única ([itemId, date]) barra a segunda e não sai push dobrado.
      await prisma.careReminderDispatch.create({ data: { itemId: item.id, date: today } });
    } catch {
      continue;
    }
    await sendPushToUser(
      item.userId,
      {
        ...routineReminderContent(item.title, item.timeOfDay),
        // itemId/dayKey: o botão "Já tomei" da notificação sabe o que marcar
        data: { screen: "rotina", kind: "reminder", itemId: item.id, dayKey: today.toISOString().slice(0, 10) },
        channel: "lembretes",
        actionCategory: reminderActionCategory(item),
      },
      // Aparelho que já agendou o lembrete de hoje no próprio celular
      // (lib/reminders/localReminders.ts) não recebe o de reserva — senão
      // tocaria duas vezes. App antigo / sem agendamento recebe normal.
      { skipToken: (token) => coveredByLocalReminders(token, today) }
    );
    sent += 1;
  }

  return sent;
}

/**
 * Aviso de "vai acabar amanhã" pra medicamento de uso contínuo —
 * idempotente via MedicationRepurchaseAlert (@@unique([medicationTrackingId]),
 * um aviso só por ficha).
 */
export async function dispatchMedicationRepurchaseAlerts(now: Date = new Date()): Promise<number> {
  const today = todayDate();

  const trackings = await prisma.medicationTracking.findMany({
    where: { active: true, alerts: { none: {} } },
    include: { checklistItems: { where: { active: true } } },
  });

  let sent = 0;
  for (const tracking of trackings) {
    const dosesPerDay = Math.max(tracking.checklistItems.length, 1);
    const runOutDate = estimateRunOutDate(
      stockBase(tracking),
      tracking.totalUnits,
      tracking.unitsPerDose,
      dosesPerDay,
      trackingDaysOfWeek(tracking.checklistItems)
    );
    if (daysBetween(today, runOutDate) !== 1) continue;
    // tratamento com prazo que termina junto com o remédio: nada a recomprar
    if (supplyCoversTreatment(medicationStart(tracking), tracking.treatmentDays, today, 1)) continue;

    await sendPushToUser(tracking.userId, {
      title: "Seu remédio está acabando 🔔",
      // Recompra rápida só existe com produto da farmácia vinculado —
      // remédio digitado à mão não tem como ser recomprado pelo app.
      body: tracking.codigoProduto
        ? `${tracking.productName} acaba amanhã. Toque pra recomprar com 1 clique.`
        : `${tracking.productName} acaba amanhã. Lembre de comprar mais.`,
      data: { screen: "medicamentos" },
      channel: "lembretes",
    });
    await prisma.medicationRepurchaseAlert.create({
      data: { medicationTrackingId: tracking.id },
    });
    sent += 1;
  }

  return sent;
}

/**
 * Dicas de meta (Metas com prazo) — diferente dos lembretes acima, não é
 * "está no horário certo agora", é "todas as dicas que já deveriam ter
 * sido enviadas até agora" (dueTipIndexes em lib/goals/goalCore.ts), pra
 * nunca perder uma dica se o cron ficar um tempo sem rodar — manda as
 * atrasadas de uma vez em vez de pular pra frente. Idempotente via
 * GoalTipDispatch (@@unique([goalId, tipIndex])).
 */
export async function dispatchDueGoalTips(now: Date = new Date()): Promise<number> {
  const today = todayDate();

  const goals = await prisma.goal.findMany({
    where: { endDate: { gte: today } },
    include: {
      tipDispatches: { select: { tipIndex: true } },
      checklistItem: { select: { category: true } },
    },
  });

  let sent = 0;
  for (const goal of goals) {
    const alreadySent = new Set(goal.tipDispatches.map((d) => d.tipIndex));
    const due = dueTipIndexes(goal, now).filter((index) => !alreadySent.has(index));

    for (const index of due) {
      await sendPushToUser(goal.userId, {
        title: `Dica pra sua meta: ${goal.title}`,
        body: pickTipForIndex(goal.metric, index, goal.checklistItem?.category),
        data: { screen: "metas" },
        channel: "novidades",
      });
      await prisma.goalTipDispatch.create({ data: { goalId: goal.id, tipIndex: index } });
      sent += 1;
    }
  }

  return sent;
}

// Horário fixo pro lembrete das trilhas de leitura diária (Pílulas de
// sabedoria / Gotas de Fé) — diferente dos lembretes de rotina, não tem
// horário configurável por usuário, é um empurrão único pela manhã.
const DAILY_READING_REMINDER_MINUTES = 8 * 60; // 08:00

/**
 * Avisa quem já começou algum tópico (tem WisdomProgress, ou seja, já leu
 * pelo menos o capítulo 1 dele) e ainda não terminou, que o capítulo de
 * hoje está liberado. Idempotente via lastNotifiedDate — não manda de novo
 * no mesmo dia se o cron rodar mais de uma vez.
 */
export async function dispatchDueWisdomReminders(now: Date = new Date()): Promise<number> {
  if (Math.abs(minutesSinceMidnight(now) - DAILY_READING_REMINDER_MINUTES) > REMINDER_TOLERANCE_MINUTES) {
    return 0;
  }

  const today = todayDate();
  // Um lembrete por USUÁRIO, não por tópico — se qualquer tópico tiver
  // capítulo disponível hoje, avisa uma vez só (evita duplicar
  // notificação quando o usuário lê mais de um tópico em paralelo).
  const rows = await prisma.wisdomProgress.findMany({
    where: { OR: [{ lastNotifiedDate: null }, { lastNotifiedDate: { not: today } }] },
  });

  const notifiedUserIds = new Set<string>();
  let sent = 0;
  for (const row of rows) {
    if (notifiedUserIds.has(row.userId)) continue;
    // capítulos do tópico vêm do banco (ReadingBook kind WISDOM, slug = topicSlug)
    const totalChapters = await getReadingChapterCount(row.topicSlug);
    if (totalChapters === 0 || row.chaptersRead >= totalChapters) continue;
    if (!isNextWisdomChapterAvailable(row.chaptersRead, row.lastReadDate, today, totalChapters)) continue;

    await sendPushToUser(row.userId, {
      title: "Sua pílula de sabedoria chegou 💊",
      body: "O capítulo de hoje já está liberado — leva menos de 5 minutos.",
      data: { screen: "pilulas-sabedoria" },
      channel: "novidades",
    });
    notifiedUserIds.add(row.userId);
    // Marca TODOS os tópicos do usuário: o cron passa 2-3 vezes na janela
    // das 08:00, e marcar só este deixava os outros avisarem de novo.
    await prisma.wisdomProgress.updateMany({
      where: { userId: row.userId },
      data: { lastNotifiedDate: today },
    });
    sent += 1;
  }

  return sent;
}

/** Mesma lógica de dispatchDueWisdomReminders, pra Gotas de Fé. */
export async function dispatchDueFaithReminders(now: Date = new Date()): Promise<number> {
  if (Math.abs(minutesSinceMidnight(now) - DAILY_READING_REMINDER_MINUTES) > REMINDER_TOLERANCE_MINUTES) {
    return 0;
  }

  const today = todayDate();
  // Um lembrete por USUÁRIO, não por livro — se qualquer livro tiver
  // capítulo disponível hoje, avisa uma vez só (evita duplicar
  // notificação quando o usuário lê mais de um livro em paralelo).
  const rows = await prisma.faithProgress.findMany({
    where: { OR: [{ lastNotifiedDate: null }, { lastNotifiedDate: { not: today } }] },
  });

  const notifiedUserIds = new Set<string>();
  let sent = 0;
  for (const row of rows) {
    if (notifiedUserIds.has(row.userId)) continue;
    const totalChapters = await getReadingChapterCount(row.bookSlug);
    if (totalChapters === 0 || row.chaptersRead >= totalChapters) continue;
    if (!isNextFaithChapterAvailable(row.chaptersRead, row.lastReadDate, today, totalChapters)) continue;

    await sendPushToUser(row.userId, {
      title: "Sua gota de fé chegou 🙏",
      body: "O capítulo de hoje já está liberado — leva menos de 5 minutos.",
      data: { screen: "gotas-de-fe" },
      channel: "novidades",
    });
    notifiedUserIds.add(row.userId);
    // Marca TODOS os livros do usuário: o cron passa 2-3 vezes na janela
    // das 08:00, e marcar só este deixava o outro livro avisar de novo.
    await prisma.faithProgress.updateMany({
      where: { userId: row.userId },
      data: { lastNotifiedDate: today },
    });
    sent += 1;
  }

  return sent;
}

/**
 * Modo cuidador: dose de remédio do titular não marcada até
 * MISSED_DOSE_ALERT_MINUTES depois do horário → push pro cuidador, uma vez
 * por vínculo, dose e dia (CaregiverAlertDispatch). Horário no relógio de
 * Brasília (o cron não vem de um celular — ver lib/timeZone.ts).
 */
export async function dispatchCaregiverMissedDoseAlerts(now: Date = new Date()): Promise<number> {
  const today = todayDate();
  const { minutes: nowMinutes, weekday } = localClock(now);

  const links = await prisma.careLink.findMany({
    where: { status: "ACTIVE", caregiverId: { not: null } },
    include: {
      titular: { select: { name: true } },
      alerts: { where: { date: today }, select: { itemId: true } },
    },
  });
  if (links.length === 0) return 0;

  const items = await prisma.careChecklistItem.findMany({
    where: {
      userId: { in: [...new Set(links.map((l) => l.titularId))] },
      active: true,
      category: "MEDICACAO",
      timeOfDay: { not: null },
    },
    include: {
      completions: { where: { date: today }, select: { id: true } },
      medicationTracking: { select: { purchaseDate: true, startDate: true, treatmentDays: true } },
    },
  });

  let sent = 0;
  for (const link of links) {
    const alerted = new Set(link.alerts.map((a) => a.itemId));
    for (const item of items) {
      if (item.userId !== link.titularId || !item.timeOfDay) continue;
      const tracking = item.medicationTracking;
      const ended = tracking ? treatmentProgress(medicationStart(tracking), tracking.treatmentDays, today)?.ended : false;
      const scheduledToday = !ended && (item.daysOfWeek.length === 0 || item.daysOfWeek.includes(weekday));
      if (
        !shouldAlertMissedDose({
          itemMinutes: parseTimeOfDay(item.timeOfDay),
          nowMinutes,
          scheduledToday,
          completed: item.completions.length > 0,
          alreadyAlerted: alerted.has(item.id),
        })
      ) {
        continue;
      }

      try {
        // registra antes de enviar: se o cron rodar duas vezes ao mesmo
        // tempo, a chave única barra o segundo envio
        await prisma.caregiverAlertDispatch.create({ data: { linkId: link.id, itemId: item.id, date: today } });
      } catch {
        continue;
      }
      const firstName = link.titular.name.split(" ")[0];
      await sendPushToUser(link.caregiverId!, {
        title: "Dose não marcada ⚠️",
        body: `${firstName} ainda não marcou ${item.title} das ${item.timeOfDay}.`,
        data: { screen: "familia" },
        channel: "cuidador",
      });
      sent += 1;
    }
  }
  return sent;
}
