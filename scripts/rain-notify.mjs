// Automated weather & rain notification script for KC108 watch via Telegram (with ntfy fallback)
import https from 'node:https';

const SUPABASE_URL = 'https://bsjjlwqzvgaypcllgmdm.supabase.co';
const SUPABASE_KEY = 'sb_publishable_fwUSJ_CyaURa4b6uE5DK5g_cnYQkuNs';
const WU_API_KEY = '38843443ec5f4f7d843443ec5f7f7d0a';
const TELEGRAM_BOT_TOKEN = (process.env.TELEGRAM_BOT_TOKEN || '').trim();
const NTFY_TOPIC = 'reihan-wx-10122026';
const SYSTEM_UUID = '00000000-0000-0000-0000-000000000000';

const STATION_CONFIG_PATH = '[הגדרת תחנה]';
const RAIN_OVERRIDE_PATH = '[תיקון גשם]';
const WATCH_ALERT_PATH = '[התראת שעון]';
const TELEGRAM_CHAT_PATH = '[הגדרת טלגרם]';

const TEMP_HOURLY_TEST_DATE = '2026-12-10';
const TEMP_HOURLY_END_HOUR = 14;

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

async function supabaseGetLatest(path, regionFilter = null) {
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

async function supabaseInsert(path, region, payloadObj) {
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

async function getActiveStation() {
  try {
    const rows = await supabaseGetLatest(STATION_CONFIG_PATH);
    for (const row of rows) {
      const parsed = JSON.parse(row.user_agent);
      if (parsed?.activeStation === 'IREIHA4' || parsed?.activeStation === 'IREIHA8') {
        return parsed.activeStation;
      }
    }
  } catch (e) {
    console.warn('Could not read station config, falling back to IREIHA4:', e.message);
  }
  return 'IREIHA4';
}

async function getAdjustedRain(dateKey, rawWuRain) {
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
  } catch (e) {
    console.warn('Could not read rain override:', e.message);
  }
  return raw;
}

async function fetchCurrentAndHourlyWind(stationId, wuDate, nowMs) {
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

  let avgWindHour = obs.metric?.windSpeed ?? null;

  if (histRes && histRes.ok) {
    try {
      const histJson = await histRes.json();
      const list = Array.isArray(histJson?.observations) ? histJson.observations : [];
      const oneHourAgoSec = Math.floor(nowMs / 1000) - 3600;
      const recentWinds = list
        .filter((item) => (item.epoch ?? 0) >= oneHourAgoSec && item.metric?.windspeedAvg !== null && item.metric?.windspeedAvg !== undefined)
        .map((item) => Number(item.metric.windspeedAvg));

      if (recentWinds.length > 0) {
        const sum = recentWinds.reduce((a, b) => a + b, 0);
        avgWindHour = Number((sum / recentWinds.length).toFixed(1));
      } else if (list.length > 0) {
        // Fallback to last up to 12 points if clock skew / sparse data
        const tailWinds = list
          .slice(-12)
          .map((item) => item.metric?.windspeedAvg)
          .filter((v) => v !== null && v !== undefined)
          .map(Number);
        if (tailWinds.length > 0) {
          avgWindHour = Number((tailWinds.reduce((a, b) => a + b, 0) / tailWinds.length).toFixed(1));
        }
      }
    } catch (e) {
      console.warn('Could not compute hourly wind average:', e.message);
    }
  }

  return {
    obs,
    avgWindHour,
  };
}

function telegramApiCall(method, payloadObj = null) {
  return new Promise((resolve, reject) => {
    const bodyStr = payloadObj ? JSON.stringify(payloadObj) : null;
    const req = https.request(
      {
        hostname: 'api.telegram.org',
        path: `/bot${TELEGRAM_BOT_TOKEN}/${method}`,
        method: bodyStr ? 'POST' : 'GET',
        family: 4, // Force IPv4 to avoid broken IPv6 routes on cloud runners
        headers: bodyStr
          ? {
              'Content-Type': 'application/json',
              'Content-Length': Buffer.byteLength(bodyStr),
            }
          : undefined,
      },
      (res) => {
        let data = '';
        res.on('data', (chunk) => {
          data += chunk;
        });
        res.on('end', () => {
          resolve({ status: res.statusCode || 0, body: data });
        });
      }
    );
    req.on('error', reject);
    if (bodyStr) req.write(bodyStr);
    req.end();
  });
}

async function getTelegramChatId() {
  if (process.env.TELEGRAM_CHAT_ID) {
    return process.env.TELEGRAM_CHAT_ID;
  }

  try {
    const rows = await supabaseGetLatest(TELEGRAM_CHAT_PATH);
    for (const row of rows) {
      const parsed = JSON.parse(row.user_agent);
      if (parsed?.chatId) {
        return String(parsed.chatId);
      }
    }
  } catch {
    // ignore
  }

  if (!TELEGRAM_BOT_TOKEN) return null;

  try {
    const res = await telegramApiCall('getUpdates');
    if (res.status >= 200 && res.status < 300) {
      const json = JSON.parse(res.body);
      const updates = Array.isArray(json?.result) ? json.result : [];
      console.log(`Telegram getUpdates returned ${updates.length} update(s).`);
      for (let i = updates.length - 1; i >= 0; i--) {
        const u = updates[i];
        const chatId = u?.message?.chat?.id ?? u?.edited_message?.chat?.id ?? u?.my_chat_member?.chat?.id;
        if (chatId) {
          await supabaseInsert(TELEGRAM_CHAT_PATH, 'telegram', { chatId: String(chatId), updatedAt: new Date().toISOString() });
          console.log('Discovered and saved Telegram chatId:', chatId);
          return String(chatId);
        }
      }
    } else {
      console.warn(`Telegram getUpdates HTTP ${res.status}: ${res.body}`);
    }
  } catch (e) {
    console.warn('Failed to fetch Telegram getUpdates:', e?.cause?.message || e.message);
  }

  return null;
}

async function sendNtfy(title, message, priority = 'default') {
  if (TELEGRAM_BOT_TOKEN) {
    const chatId = await getTelegramChatId();
    if (!chatId) {
      throw new Error('Telegram bot token is configured, but no chatId found yet. Send a message to the bot first.');
    }
    const res = await telegramApiCall('sendMessage', {
      chat_id: chatId,
      text: message,
    });
    if (res.status < 200 || res.status >= 300) {
      throw new Error(`Telegram sendMessage failed: ${res.status} ${res.body}`);
    }
    console.log(`Sent Telegram [${title}]: ${message}`);
    return;
  }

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
  console.log(`Sent ntfy [${title}]: ${message}`);
}

async function main() {
  const { dateKey, wuDate, hour, minute, nowMs } = getIsraelNowParts();
  console.log(`Israel time check: date=${dateKey}, time=${String(hour).padStart(2, '0')}:${String(minute).padStart(2, '0')}`);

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
    hourlyTestHours: [],
    special0730Sent: false,
    special0745Sent: false,
    special0750Sent: false,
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
          special0730Sent: Boolean(parsed.special0730Sent),
          special0745Sent: Boolean(parsed.special0745Sent),
          special0750Sent: Boolean(parsed.special0750Sent),
        };
      }
    } catch {
      // keep default state
    }
  }

  const temp = obs.metric?.temp ?? '--';
  const wind = obs.metric?.windSpeed ?? '--';
  const rainToday = await getAdjustedRain(dateKey, obs.metric?.precipTotal);
  const avgWindStr = avgWindHour !== null && avgWindHour !== undefined ? `${avgWindHour}` : '--';

  const formatWatchMessage = (headerText) => {
    const rlm = '\u200F';
    return [
      `${rlm}${headerText}`,
      `${rlm}טמפ׳: ${temp} מ"צ`,
      `${rlm}גשם: ${rainToday.toFixed(1)} מ"מ`,
      `${rlm}רוח: ${wind} קמ"ש, ממוצע ${avgWindStr}`,
    ].join('\n');
  };
  let stateChanged = false;

  // 1. Fixed daily 06:30 morning notification (window 06:25-07:15 to tolerate cron jitter)
  const inMorningWindow = (hour === 6 && minute >= 25) || (hour === 7 && minute <= 15);
  if (inMorningWindow && !state.morningSent) {
    await sendNtfy('Reihan Morning Weather', formatWatchMessage('בוקר טוב מתחנת ריחן'));
    state.morningSent = true;
    stateChanged = true;
  }

  // One-time special alerts on 2026-12-16
  if (dateKey === '2026-12-16' && hour === 7 && minute >= 25 && minute <= 39 && !state.special0730Sent) {
    await sendNtfy('Reihan 07:30 Check', formatWatchMessage('בדיקת בוקר מתחנת ריחן'));
    state.special0730Sent = true;
    stateChanged = true;
  }

  if (dateKey === '2026-12-16' && hour === 7 && minute >= 40 && minute <= 47 && !state.special0745Sent) {
    await sendNtfy('Reihan 07:45 Check', formatWatchMessage('בדיקת תחנת ריחן'));
    state.special0745Sent = true;
    stateChanged = true;
  }

  if (dateKey === '2026-12-16' && ((hour === 7 && minute >= 48) || (hour === 8 && minute <= 10)) && !state.special0750Sent) {
    await sendNtfy('Reihan 07:50 Check', formatWatchMessage('בדיקת תחנת ריחן'));
    state.special0750Sent = true;
    stateChanged = true;
  }

  // 2. Smart rain notifications (>= 0.5mm start, then every 5mm step: 5, 10, 15, ...)
  const currentStep = Math.floor(rainToday / 5) * 5;
  if (rainToday >= 0.5 && !state.rainStartSent) {
    await sendNtfy('Reihan Rain Start', formatWatchMessage('התחיל גשם בתחנת ריחן'), 'high');
    state.rainStartSent = true;
    if (currentStep >= 5) {
      state.lastRainStep = currentStep;
    }
    stateChanged = true;
  } else if (currentStep >= 5 && currentStep > state.lastRainStep) {
    await sendNtfy(`Reihan Rain ${currentStep}mm`, formatWatchMessage(`גשם ${currentStep} מ"מ בתחנת ריחן`), 'high');
    state.lastRainStep = currentStep;
    stateChanged = true;
  }

  // 3. Temporary hourly test ONLY on 2026-12-10 until 14:00 Israel time (auto-expires after 14:00)
  const forceTest = process.env.FORCE_TEST === 'true';
  if (
    forceTest ||
    (dateKey === TEMP_HOURLY_TEST_DATE && hour >= 9 && hour <= TEMP_HOURLY_END_HOUR && !state.hourlyTestHours.includes(hour))
  ) {
    if (!forceTest) {
      state.hourlyTestHours.push(hour);
      stateChanged = true;
    }
    await sendNtfy(`Reihan Hourly (${String(hour).padStart(2, '0')}:00)`, formatWatchMessage('תחנת ריחן'));
  }

  if (stateChanged) {
    await supabaseInsert(WATCH_ALERT_PATH, dateKey, state);
  } else {
    console.log('No notification needed in this check.');
  }
}

main().catch((err) => {
  console.error('rain-notify failed:', err);
  process.exit(1);
});
