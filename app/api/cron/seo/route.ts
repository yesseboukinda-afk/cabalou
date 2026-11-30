import { NextRequest, NextResponse } from "next/server";
import { initializeDatabase } from "../../../../lib/db";
import { replaceSearchConsoleMetrics } from "../../../../lib/service";
import { fetchGoogleSearchConsoleMetrics, validateGoogleSearchConsoleDateRange } from "../../../../lib/integrations";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

function weeklyRange() {
  const end = new Date();
  end.setUTCHours(0, 0, 0, 0);
  end.setUTCDate(end.getUTCDate() - 3);
  const start = new Date(end);
  start.setUTCDate(start.getUTCDate() - 27);
  return { startDate: start.toISOString().slice(0, 10), endDate: end.toISOString().slice(0, 10) };
}

async function runScheduledSync(request: NextRequest) {
  const secret = (process.env.CRON_SECRET ?? process.env.CABALOU_CRON_SECRET)?.trim();
  if (!secret) {
    return NextResponse.json({ error: "Synchronisation planifiée non configurée." }, { status: 503 });
  }
  const authorization = request.headers.get("authorization");
  if (authorization !== `Bearer ${secret}`) {
    return NextResponse.json({ error: "Accès refusé." }, { status: 401 });
  }

  try {
    await initializeDatabase();
    const plannedRange = weeklyRange();
    const range = validateGoogleSearchConsoleDateRange(plannedRange.startDate, plannedRange.endDate);
    const { metrics, dailyMetrics } = await fetchGoogleSearchConsoleMetrics(range.startDate, range.endDate);
    await replaceSearchConsoleMetrics(null, range.startDate, range.endDate, metrics, dailyMetrics);
    return NextResponse.json({
      ok: true,
      start_date: range.startDate,
      end_date: range.endDate,
      rows_synced: metrics.length + dailyMetrics.length,
    });
  } catch (error) {
    console.error("Automatic Search Console sync failed:", error instanceof Error ? error.message : "UnknownError");
    return NextResponse.json({ error: "La synchronisation Search Console a échoué." }, { status: 500 });
  }
}

export async function GET(request: NextRequest) {
  return runScheduledSync(request);
}

export async function POST(request: NextRequest) {
  return runScheduledSync(request);
}
