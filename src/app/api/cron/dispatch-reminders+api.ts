import {
  dispatchCaregiverMissedDoseAlerts,
  dispatchDueFaithReminders,
  dispatchDueGoalTips,
  dispatchDueRoutineReminders,
  dispatchDueWisdomReminders,
  dispatchMedicationRepurchaseAlerts,
} from "@/lib/reminders/dispatchCore";
import { dispatchLoyaltyStoreSync } from "@/lib/loyalty/loyaltyCore";
import { dispatchWalletExpirations } from "@/lib/wallet/redemptionCore";
import { checkPushReceipts } from "@/lib/push/expoPush";

// Chamada a cada minuto pelo próprio server.js (agendador interno). O
// workflow do GitHub Actions continua como reserva, mas não dá pra contar
// com ele: o "*/5" dele rodava, na prática, a cada 4–20 horas.
//
// O que depende do relógio (lembretes, alerta do cuidador, 08:00 das
// leituras) roda em toda chamada. O resto não precisa de minuto certo e
// faz consulta pesada (ou chama a loja/Expo) — roda no máximo a cada
// SLOW_TASKS_INTERVAL_MS. O processo é um só e fica no ar (server.js),
// então esse controle em memória vale entre as chamadas.
const SLOW_TASKS_INTERVAL_MS = 15 * 60 * 1000;
let lastSlowRun = 0;

export async function POST(request: Request) {
  const secret = process.env.CRON_SECRET;
  const authHeader = request.headers.get("authorization");
  if (!secret || authHeader !== `Bearer ${secret}`) {
    return Response.json({ error: "Não autorizado" }, { status: 401 });
  }

  const nowMs = Date.now();
  const runSlow = nowMs - lastSlowRun >= SLOW_TASKS_INTERVAL_MS;
  if (runSlow) lastSlowRun = nowMs;

  const [routineReminders, medicationAlerts, goalTips, wisdomReminders, faithReminders, caregiverAlerts] = await Promise.all([
    dispatchDueRoutineReminders(),
    dispatchMedicationRepurchaseAlerts(),
    dispatchDueGoalTips(),
    dispatchDueWisdomReminders(),
    dispatchDueFaithReminders(),
    dispatchCaregiverMissedDoseAlerts(),
  ]);

  const [loyaltyStoreStamps, walletExpirations, deadPushTokens] = runSlow
    ? await Promise.all([
        dispatchLoyaltyStoreSync(),
        dispatchWalletExpirations(),
        // recibos dos pushes de rodadas anteriores (os desta ainda não têm)
        checkPushReceipts(),
      ])
    : [null, null, null];

  return Response.json({ routineReminders, medicationAlerts, goalTips, wisdomReminders, faithReminders, caregiverAlerts, loyaltyStoreStamps, walletExpirations, deadPushTokens });
}
