const SUPABASE_URL = Deno.env.get('SUPABASE_URL') || 'https://bsjjlwqzvgaypcllgmdm.supabase.co';
const SUPABASE_KEY = Deno.env.get('SUPABASE_ANON_KEY') || 'sb_publishable_fwUSJ_CyaURa4b6uE5DK5g_cnYQkuNs';
const WU_API_KEY = Deno.env.get('WEATHER_API_KEY') || '38843443ec5f4f7d843443ec5f7f7d0a';
const NTFY_TOPIC = 'reihan-wx-10122026';
const SYSTEM_UUID = '00000000-0000-0000-0000-000000000000';

const STATION_CONFIG_PATH = '[הגדרת תחנה]';
const RAIN_OVERRIDE_PATH = '[תיקון גשם]';
const WATCH_ALERT_PATH = '[התראת שעון]';

const TEMP_HOURLY_TEST_DATE = '2026-12-10';
const TEMP_HOURLY_END_HOUR = 14;

const corsHeaders = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': 'authorization, x-client-info, apikey, content-type',
  'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
};

function getIsraelNowParts() {
  const now = new Date();
  const fmt = new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Asia/Jerusalem',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    hour12: false,
  });
  const parts = Object.fromEntries(fmt.formatToParts(now).map((p) => [p.type, p.value]));
  const hourNum = Number(parts.hour) % 24;
  return {
    dateKey: `${parts.year}-${parts.month}-${parts.day}`,
    wuDate: `${parts.year}${parts.month}${parts.day}`,
    hour: hourNum,
    minute: Number(parts.minute),
    nowMs: now.getTime(),
  };
}

async function supabaseGetLatest(path: string, regionFilter: string | null = null) {
  let url = `${SUPABASE_URL}/rest/v1/arbel_weather_page_views?path=eq.${encodeURIComponent(path)}&order=created_at.desc&limit=10`;
  if (regionFilter) {
    url += `&region=eq.${encodeURIComponent(regionFilter)}`;
  }
  const res = await fetch(url, {
    headers: {
      apikey: SUPABASE_KEY,
      Authorization: `Bearer ${SUPABASE_KEY}`,
    },
  });
  if (!res.ok) return [];
  return res.json();
}

async function supabaseInsert(path: string, region: string, payloadObj: unknown) {
  const res = await fetch(`${SUPABASE_URL}/rest/v1/arbel_weather_page_views`, {
    method: 'POST',
    headers: {
      apikey: SUPABASE_KEY,
      Authorization: `Bearer ${SUPABASE_KEY}`,
      'Content-Type': 'application/json',
      Prefer: 'return=minimal',
    },
    body: JSON.stringify([
      {
        visitor_id: SYSTEM_UUID,
        path,
        region,
        country: 'Admin',
        user_agent: JSON.stringify(payloadObj),
      },
    ]),
  });
  if (!res.ok) {
    console.error('Supabase insert error:', res.status, await res.text());
  }
}

async function getActiveStation(): Promise<string> {
  try {
    const rows = await supabaseGetLatest(STATION_CONFIG_PATH);
    for (const row of rows) {
      const parsed = JSON.parse(row.user_agent);
      if (parsed?.activeStation === 'IREIHA4' || parsed?.activeStation === 'IREIHA8') {
        return parsed.activeStation;
      }
    }
  } catch {
    // fallback
  }
  return 'IREIHA4';
}

async function getAdjustedRain(dateKey: string, rawWuRain: number | null | undefined): Promise<number> {
  const raw = Math.max(0, Number(rawWuRain ?? 0));
  try {
    const rows = await supabaseGetLatest(RAIN_OVERRIDE_PATH, dateKey);
    if (rows.length > 0) {
      const ov = JSON.parse(rows[0].user_agent);
      if (ov && ov.active) {
        if (ov.delta >= 0) {
          return raw >= ov.wuBaseline
            ? Number((ov.targetRain + (raw - ov.wuBaseline)).toFixed(2))
            : Number((ov.targetRain + raw).toFixed(2));
        }
        return Number(Math.max(0, raw + ov.delta).toFixed(2));
      }
    }
  } catch {
    // ignore
  }
  return raw;
}

async function fetchCurrentAndHourlyWind(stationId: string, wuDate: string, nowMs: number) {
  const currentUrl = `https://api.weather.com/v2/pws/observations/current?stationId=${stationId}&format=json&units=m&apiKey=${WU_API_KEY}`;
  const historyUrl = `https://api.weather.com/v2/pws/history/all?stationId=${stationId}&format=json&units=m&date=${wuDate}&apiKey=${WU_API_KEY}`;

  const [curRes, histRes] = await Promise.all([
    fetch(currentUrl),
    fetch(historyUrl).catch(() => null),
  ]);

  if (!curRes.ok) {
    throw new Error(`WU current API error: ${curRes.status}`);
  }

  const curJson = await curRes.json();
  const obs = curJson?.observations?.[0];
  if (!obs) {
    throw new Error('No current observation returned from WU');
  }

  let avgWindHour: number | null = obs.metric?.windSpeed ?? null;

  if (histRes && histRes.ok) {
    try {
      const histJson = await histRes.json();
      const list = Array.isArray(histJson?.observations) ? histJson.observations : [];
      const oneHourAgoSec = Math.floor(nowMs / 1000) - 3600;
      const recentWinds = list
        .filter((item: any) => (item.epoch ?? 0) >= oneHourAgoSec && item.metric?.windspeedAvg !== null && item.metric?.windspeedAvg !== undefined)
        .map((item: any) => Number(item.metric.windspeedAvg));

      if (recentWinds.length > 0) {
        const sum = recentWinds.reduce((a: number, b: number) => a + b, 0);
        avgWindHour = Number((sum / recentWinds.length).toFixed(1));
      } else if (list.length > 0) {
        const tailWinds = list
          .slice(-12)
          .map((item: any) => item.metric?.windspeedAvg)
          .filter((v: any) => v !== null && v !== undefined)
          .map(Number);
        if (tailWinds.length > 0) {
          avgWindHour = Number((tailWinds.reduce((a: number, b: number) => a + b, 0) / tailWinds.length).toFixed(1));
        }
      }
    } catch {
      // ignore
    }
  }

  return { obs, avgWindHour };
}

async function sendNtfy(title: string, message: string, priority = 'default') {
  const res = await fetch(`https://ntfy.sh/${NTFY_TOPIC}`, {
    method: 'POST',
    headers: {
      Title: title,
      Priority: priority,
    },
    body: message,
  });
  if (!res.ok) {
    throw new Error(`ntfy send failed: ${res.status} ${await res.text()}`);
  }
}

Deno.serve(async (req: Request) => {
  if (req.method === 'OPTIONS') {
    return new Response(null, { headers: corsHeaders });
  }

  try {
    const url = new URL(req.url);
    const forceTest = url.searchParams.get('test') === 'true';

    const { dateKey, wuDate, hour, minute, nowMs } = getIsraelNowParts();
    const stationId = await getActiveStation();

    const [{ obs, avgWindHour }, stateRows] = await Promise.all([
      fetchCurrentAndHourlyWind(stationId, wuDate, nowMs),
      supabaseGetLatest(WATCH_ALERT_PATH, dateKey),
    ]);

    let state = {
      date: dateKey,
      morningSent: false,
      rainStartSent: false,
      lastRainStep: 0,
      hourlyTestHours: [] as number[],
    };

    if (stateRows.length > 0) {
      try {
        const parsed = JSON.parse(stateRows[0].user_agent);
        if (parsed && parsed.date === dateKey) {
          state = {
            date: dateKey,
            morningSent: Boolean(parsed.morningSent),
            rainStartSent: Boolean(parsed.rainStartSent),
            lastRainStep: Number(parsed.lastRainStep ?? 0),
            hourlyTestHours: Array.isArray(parsed.hourlyTestHours) ? parsed.hourlyTestHours : [],
          };
        }
      } catch {
        // default
      }
    }

    const temp = obs.metric?.temp ?? '--';
    const wind = obs.metric?.windSpeed ?? '--';
    const rainToday = await getAdjustedRain(dateKey, obs.metric?.precipTotal);
    const avgWindStr = avgWindHour !== null && avgWindHour !== undefined ? `${avgWindHour}` : '--';

    const summaryLine = `ריחן: ${temp}° | גשם: ${rainToday.toFixed(1)} מ״מ | רוח: ${wind} קמ״ש (ממוצע שעה: ${avgWindStr})`;
    const sent: string[] = [];
    let stateChanged = false;

    // 1. Fixed daily 06:30 morning notification (window 06:25-07:15)
    const inMorningWindow = (hour === 6 && minute >= 25) || (hour === 7 && minute <= 15);
    if (inMorningWindow && !state.morningSent) {
      await sendNtfy('Reihan Morning Weather', `בוקר טוב! ${summaryLine}`);
      state.morningSent = true;
      stateChanged = true;
      sent.push('morning');
    }

    // 2. Smart rain notifications (>= 0.5mm start, then every 5mm step)
    const currentStep = Math.floor(rainToday / 5) * 5;
    if (rainToday >= 0.5 && !state.rainStartSent) {
      await sendNtfy('Reihan Rain Start', `התחיל גשם! ${summaryLine}`, 'high');
      state.rainStartSent = true;
      if (currentStep >= 5) {
        state.lastRainStep = currentStep;
      }
      stateChanged = true;
      sent.push('rain_start');
    } else if (currentStep >= 5 && currentStep > state.lastRainStep) {
      await sendNtfy(`Reihan Rain ${currentStep}mm`, `מדרגת ${currentStep} מ״מ! ${summaryLine}`, 'high');
      state.lastRainStep = currentStep;
      stateChanged = true;
      sent.push(`rain_${currentStep}mm`);
    }

    // 3. Temporary hourly test ONLY on 2026-12-10 until 14:00 Israel time
    if (
      forceTest ||
      (dateKey === TEMP_HOURLY_TEST_DATE && hour >= 9 && hour <= TEMP_HOURLY_END_HOUR && !state.hourlyTestHours.includes(hour))
    ) {
      if (!forceTest) {
        state.hourlyTestHours.push(hour);
        stateChanged = true;
      }
      await sendNtfy(`Reihan Hourly (${String(hour).padStart(2, '0')}:00)`, summaryLine);
      sent.push(`hourly_${hour}`);
    }

    if (stateChanged) {
      await supabaseInsert(WATCH_ALERT_PATH, dateKey, state);
    }

    return new Response(
      JSON.stringify({
        ok: true,
        israelTime: `${dateKey} ${String(hour).padStart(2, '0')}:${String(minute).padStart(2, '0')}`,
        stationId,
        sent,
        summaryLine,
      }),
      { headers: { ...corsHeaders, 'Content-Type': 'application/json' } }
    );
  } catch (error) {
    console.error('Error in rain-notify:', error);
    return new Response(
      JSON.stringify({ ok: false, error: error instanceof Error ? error.message : 'Unknown error' }),
      { status: 500, headers: { ...corsHeaders, 'Content-Type': 'application/json' } }
    );
  }
});
