/**
 * 視傳系設備預約系統 - Cloudflare Worker + Static Assets 後端 API
 * 資料庫：Cloudflare D1 (綁定名稱: DB)
 * 靜態資源：public/ (綁定名稱: ASSETS)
 * 環境變數：ADMIN_PASSWORD, DISCORD_WEBHOOK_URL, TOKEN_SECRET
 */

const VALID_DEVICES = {
  'large-format': '大圖輸出機',
  'packaging-cut': '包裝切割機',
  'uv-printer': '平台 UV 機',
  'digital-screen': '數位製版機',
  'laser-cut': '雷射切割機'
};

const SLOT_LABELS = [
  '08:00-09:00',
  '09:00-10:00',
  '10:00-11:00',
  '11:00-12:00',
  '12:00-13:00',
  '13:00-14:00',
  '14:00-15:00',
  '15:00-16:00',
  '16:00-17:00'
];

const STATUS_ZH = {
  pending: '待審核',
  approved: '已通過',
  rejected: '已駁回'
};

// ==================== 工具函式 ====================

function jsonResponse(data, status = 200) {
  return new Response(JSON.stringify(data), {
    status,
    headers: {
      'Content-Type': 'application/json; charset=utf-8',
      'Cache-Control': 'no-store'
    }
  });
}

// 取得台灣時間 (UTC+8) 的 yyyy-MM-dd 字串
function getTaiwanDateStr(offsetDays = 0) {
  const now = new Date();
  const twMs = now.getTime() + 8 * 60 * 60 * 1000 + offsetDays * 24 * 60 * 60 * 1000;
  const twDate = new Date(twMs);
  const y = twDate.getUTCFullYear();
  const m = String(twDate.getUTCMonth() + 1).padStart(2, '0');
  const d = String(twDate.getUTCDate()).padStart(2, '0');
  return `${y}-${m}-${d}`;
}

function getDayOfWeek(dateStr) {
  const [y, m, d] = dateStr.split('-').map(Number);
  return new Date(Date.UTC(y, m - 1, d)).getUTCDay();
}

function getMergedTimeLabel(slotIndexes) {
  if (!Array.isArray(slotIndexes) || slotIndexes.length === 0) return '';
  const sorted = [...slotIndexes].sort((a, b) => a - b);
  const groups = [];
  let cur = [sorted[0]];
  for (let i = 1; i < sorted.length; i++) {
    if (sorted[i] === sorted[i - 1] + 1) {
      cur.push(sorted[i]);
    } else {
      groups.push(cur);
      cur = [sorted[i]];
    }
  }
  groups.push(cur);
  return groups
    .map((g) => {
      const start = SLOT_LABELS[g[0]]?.split('-')[0] || '';
      const end = SLOT_LABELS[g[g.length - 1]]?.split('-')[1] || '';
      return `${start}-${end}`;
    })
    .join(', ');
}

function normalizePhone(raw) {
  const phone = String(raw || '').trim();
  if (phone.length === 9 && phone.startsWith('9')) {
    return '0' + phone;
  }
  return phone;
}

// ==================== HMAC-SHA256 權限驗證 ====================

async function hmacSign(message, secret) {
  const enc = new TextEncoder();
  const key = await crypto.subtle.importKey(
    'raw',
    enc.encode(secret),
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['sign']
  );
  const sig = await crypto.subtle.sign('HMAC', key, enc.encode(message));
  return btoa(String.fromCharCode(...new Uint8Array(sig)))
    .replace(/\+/g, '-')
    .replace(/\//g, '_')
    .replace(/=+$/, '');
}

async function createAdminToken(env) {
  const secret = env.TOKEN_SECRET || env.ADMIN_PASSWORD || 'fallback-dev-secret';
  const payload = btoa(
    JSON.stringify({
      role: 'admin',
      exp: Date.now() + 24 * 60 * 60 * 1000
    })
  );
  const sig = await hmacSign(payload, secret);
  return `${payload}.${sig}`;
}

async function verifyAdminRequest(request, env) {
  const authHeader = request.headers.get('Authorization') || '';
  const token = authHeader.startsWith('Bearer ') ? authHeader.slice(7).trim() : '';
  if (!token || !token.includes('.')) return false;

  const [payload, sig] = token.split('.');
  const secret = env.TOKEN_SECRET || env.ADMIN_PASSWORD || 'fallback-dev-secret';
  const expectedSig = await hmacSign(payload, secret);
  if (sig !== expectedSig) return false;

  try {
    const parsed = JSON.parse(atob(payload));
    return parsed.role === 'admin' && typeof parsed.exp === 'number' && parsed.exp > Date.now();
  } catch {
    return false;
  }
}

// ==================== Discord Webhook 通知 ====================

async function sendDiscordNotification(booking, type, env) {
  const webhookUrl = env.DISCORD_WEBHOOK_URL;
  if (!webhookUrl || !webhookUrl.startsWith('http')) return;

  const deviceName = VALID_DEVICES[booking.deviceId] || booking.deviceId;
  const timeStrings = getMergedTimeLabel(booking.slotIndexes);
  const daysNames = ['週日', '週一', '週二', '週三', '週四', '週五', '週六'];
  const weekDayText = daysNames[getDayOfWeek(booking.date)];

  let contentText = '';
  let embedTitle = '';
  let embedColor = 0;
  let footerText = '';

  if (type === 'approved') {
    contentText = `✅ **此筆預約已被 TA 接單！**\n負責 TA：${booking.operatorTA}`;
    embedTitle = '✅ 預約申請已被 TA 接單核准！';
    embedColor = 3066993;
    footerText = '負責 TA 已完成簽核，請確認器材運作與當日準備事項';
  } else {
    contentText =
      `📢 **設備預約申請！**\n` +
      `預約人：${booking.studentClass} ${booking.studentName}\n` +
      `日期星期時間：${booking.date} (${weekDayText}) ${timeStrings}\n` +
      `設備：${deviceName}\n` +
      `👉 **要接的 TA 再上系統接單**`;
    embedTitle = '📅 收到新的設備預約申請！';
    embedColor = 1810595;
    footerText = '請當班 TA 記得進入管理後台進行簽核簽收流程';
  }

  const fields = [
    { name: '🛠️ 預約設備', value: deviceName, inline: true },
    { name: '📆 預約日期', value: `${booking.date} (${weekDayText})`, inline: true },
    { name: '⏰ 預約時段', value: timeStrings, inline: false },
    { name: '👤 預約同學', value: `${booking.studentClass} — ${booking.studentName}`, inline: true },
    { name: '📞 聯絡電話', value: booking.studentPhone, inline: true }
  ];

  if (type === 'approved' && booking.operatorTA) {
    fields.push({ name: '🧑‍🔧 負責操作 TA', value: `🌟 ${booking.operatorTA}`, inline: false });
  }

  const payload = {
    content: contentText,
    embeds: [
      {
        title: embedTitle,
        color: embedColor,
        fields,
        footer: { text: footerText },
        timestamp: new Date().toISOString()
      }
    ]
  };

  try {
    await fetch(webhookUrl, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload)
    });
  } catch (err) {
    console.error('Discord 通知發送失敗:', err);
  }
}

// ==================== 讀取設定工具 ====================

async function loadSlotSettings(db) {
  const slotSettings = {};
  for (const devId of Object.keys(VALID_DEVICES)) {
    slotSettings[devId] = {};
    for (let day = 0; day <= 5; day++) {
      slotSettings[devId][day] = {};
    }
  }

  const { results } = await db
    .prepare('SELECT device_id, day, slot_value, is_open FROM slot_settings')
    .all();

  for (const row of results || []) {
    if (slotSettings[row.device_id] && slotSettings[row.device_id][row.day]) {
      slotSettings[row.device_id][row.day][row.slot_value] = row.is_open === 1;
    }
  }
  return slotSettings;
}

// ==================== API 路由處理 ====================

async function handleApi(request, env, ctx) {
  const url = new URL(request.url);
  const path = url.pathname.replace(/^\/api\/?/, '').replace(/\/$/, '');
  const method = request.method.toUpperCase();

  if (!env.DB) {
    return jsonResponse({ error: '尚未綁定 Cloudflare D1 資料庫 (DB)' }, 500);
  }

  try {
    // 1. GET /api/data - 讀取近 60 天與未來預約 + 設備開放時段
    if (method === 'GET' && path === 'data') {
      const isAdmin = await verifyAdminRequest(request, env);
      const cutoffDate = getTaiwanDateStr(-60);

      const { results: bookingRows } = await env.DB.prepare(
        `SELECT id, date, device_id, slot_indexes, student_class, student_name, student_phone, status, operator_ta
         FROM bookings
         WHERE date >= ?
         ORDER BY date DESC, id DESC`
      )
        .bind(cutoffDate)
        .all();

      const bookings = (bookingRows || []).map((row) => {
        let slotIndexes = [];
        try {
          slotIndexes = JSON.parse(row.slot_indexes);
        } catch {
          slotIndexes = [];
        }
        return {
          id: row.id,
          date: row.date,
          deviceId: row.device_id,
          slotIndexes,
          studentClass: row.student_class,
          studentName: row.student_name,
          studentPhone: isAdmin ? normalizePhone(row.student_phone) : '',
          status: row.status,
          operatorTA: row.operator_ta || ''
        };
      });

      const slotSettings = await loadSlotSettings(env.DB);
      return jsonResponse({ bookings, slotSettings, isAdmin });
    }

    // 2. POST /api/auth/login - 管理後台登入驗證
    if (method === 'POST' && path === 'auth/login') {
      const body = await request.json();
      const inputPwd = String(body.password || '').trim();
      const adminPwd = String(env.ADMIN_PASSWORD || '').trim();

      if (!adminPwd) {
        return jsonResponse({ error: '伺服器尚未設定 ADMIN_PASSWORD 環境變數' }, 500);
      }

      if (inputPwd !== adminPwd) {
        return jsonResponse({ ok: false, error: '密碼錯誤，請重新輸入！' }, 401);
      }

      const token = await createAdminToken(env);
      return jsonResponse({ ok: true, token });
    }

    // 3. POST /api/bookings - 送出新預約申請
    if (method === 'POST' && path === 'bookings') {
      const body = await request.json();
      const deviceId = String(body.deviceId || '').trim();
      const date = String(body.date || '').trim();
      const studentClass = String(body.studentClass || '').trim();
      const studentName = String(body.studentName || '').trim();
      const studentPhone = normalizePhone(body.studentPhone);
      const rawSlots = Array.isArray(body.slotIndexes) ? body.slotIndexes : [];
      const slotIndexes = [...new Set(rawSlots.map(Number).filter((n) => Number.isInteger(n) && n >= 0 && n <= 8))].sort(
        (a, b) => a - b
      );

      if (!VALID_DEVICES[deviceId]) {
        return jsonResponse({ error: '無效的設備選項' }, 400);
      }
      if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) {
        return jsonResponse({ error: '預約日期格式不正確' }, 400);
      }
      if (slotIndexes.length === 0) {
        return jsonResponse({ error: '請至少選擇一個預約時段' }, 400);
      }
      if (!studentClass || !studentName || !studentPhone) {
        return jsonResponse({ error: '請完整填寫班級、姓名與聯絡電話' }, 400);
      }

      const todayTW = getTaiwanDateStr(0);
      if (date <= todayTW) {
        return jsonResponse({ error: '最晚需於使用前一天完成預約，不接受當日或過去時段' }, 400);
      }

      const dayOfWeek = getDayOfWeek(date);
      if (dayOfWeek === 0 || dayOfWeek === 6) {
        return jsonResponse({ error: '週末不開放設備預約' }, 400);
      }

      const slotSettings = await loadSlotSettings(env.DB);
      if (slotSettings[deviceId]?.[0]?.[0] === false) {
        return jsonResponse({ error: '此設備目前處於停用維護狀態，暫不開放預約' }, 400);
      }
      for (const s of slotIndexes) {
        if (slotSettings[deviceId]?.[dayOfWeek]?.[s] === false) {
          return jsonResponse({ error: `時段 ${SLOT_LABELS[s]} 目前不開放預約` }, 400);
        }
      }

      const { results: existing } = await env.DB.prepare(
        `SELECT slot_indexes FROM bookings WHERE device_id = ? AND date = ? AND status != 'rejected'`
      )
        .bind(deviceId, date)
        .all();

      const occupiedSet = new Set();
      for (const row of existing || []) {
        try {
          const arr = JSON.parse(row.slot_indexes);
          if (Array.isArray(arr)) arr.forEach((n) => occupiedSet.add(Number(n)));
        } catch {
          // ignore
        }
      }
      const conflictSlots = slotIndexes.filter((s) => occupiedSet.has(s));
      if (conflictSlots.length > 0) {
        return jsonResponse(
          { error: `所選時段（${getMergedTimeLabel(conflictSlots)}）已被其他同學預約，請重新整理後再選` },
          409
        );
      }

      const id = `b-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`;
      await env.DB.prepare(
        `INSERT INTO bookings (id, date, device_id, slot_indexes, student_class, student_name, student_phone, status, operator_ta)
         VALUES (?, ?, ?, ?, ?, ?, ?, 'pending', '')`
      )
        .bind(id, date, deviceId, JSON.stringify(slotIndexes), studentClass, studentName, studentPhone)
        .run();

      const newBooking = {
        id,
        date,
        deviceId,
        slotIndexes,
        studentClass,
        studentName,
        studentPhone,
        status: 'pending',
        operatorTA: ''
      };

      ctx.waitUntil(sendDiscordNotification(newBooking, 'new', env));
      return jsonResponse({ ok: true, id }, 201);
    }

    // ==================== 管理後台專屬 API ====================

    const isAdmin = await verifyAdminRequest(request, env);
    if (!isAdmin) {
      return jsonResponse({ error: '管理員驗證已逾時或未授權，請重新登入後台' }, 401);
    }

    // 4. PATCH /api/bookings/:id
    if (method === 'PATCH' && path.startsWith('bookings/')) {
      const bookingId = decodeURIComponent(path.slice('bookings/'.length));
      const body = await request.json();
      const status = body.status;
      const operatorTA = String(body.operatorTA || '').trim();

      if (!['approved', 'rejected', 'pending'].includes(status)) {
        return jsonResponse({ error: '無效的審核狀態' }, 400);
      }
      if (status === 'approved' && !operatorTA) {
        return jsonResponse({ error: '核准時必須填寫負責操作 TA 姓名' }, 400);
      }

      const existing = await env.DB.prepare(
        `SELECT id, date, device_id, slot_indexes, student_class, student_name, student_phone FROM bookings WHERE id = ?`
      )
        .bind(bookingId)
        .first();

      if (!existing) {
        return jsonResponse({ error: '找不到對應的預約紀錄' }, 404);
      }

      await env.DB.prepare(`UPDATE bookings SET status = ?, operator_ta = ? WHERE id = ?`)
        .bind(status, status === 'approved' ? operatorTA : '', bookingId)
        .run();

      if (status === 'approved') {
        let slotIndexes = [];
        try {
          slotIndexes = JSON.parse(existing.slot_indexes);
        } catch {
          slotIndexes = [];
        }
        const approvedBooking = {
          id: existing.id,
          date: existing.date,
          deviceId: existing.device_id,
          slotIndexes,
          studentClass: existing.student_class,
          studentName: existing.student_name,
          studentPhone: normalizePhone(existing.student_phone),
          status: 'approved',
          operatorTA
        };
        ctx.waitUntil(sendDiscordNotification(approvedBooking, 'approved', env));
      }

      return jsonResponse({ ok: true });
    }

    // 5. DELETE /api/bookings/:id
    if (method === 'DELETE' && path.startsWith('bookings/')) {
      const bookingId = decodeURIComponent(path.slice('bookings/'.length));
      const res = await env.DB.prepare(`DELETE FROM bookings WHERE id = ?`).bind(bookingId).run();
      if (!res.meta || res.meta.changes === 0) {
        return jsonResponse({ error: '找不到欲刪除的預約紀錄' }, 404);
      }
      return jsonResponse({ ok: true });
    }

    // 6. DELETE /api/bookings
    if (method === 'DELETE' && path === 'bookings') {
      await env.DB.prepare(`DELETE FROM bookings`).run();
      return jsonResponse({ ok: true });
    }

    // 7. PUT /api/settings/:deviceId
    if (method === 'PUT' && path.startsWith('settings/')) {
      const deviceId = decodeURIComponent(path.slice('settings/'.length));
      if (!VALID_DEVICES[deviceId]) {
        return jsonResponse({ error: '無效的設備 ID' }, 400);
      }

      const body = await request.json();
      const deviceSettings = body.deviceSettings || {};
      const stmts = [env.DB.prepare(`DELETE FROM slot_settings WHERE device_id = ?`).bind(deviceId)];

      for (const [dayKey, slotsObj] of Object.entries(deviceSettings)) {
        const day = parseInt(dayKey, 10);
        if (!Number.isInteger(day) || day < 0 || day > 5) continue;
        if (!slotsObj || typeof slotsObj !== 'object') continue;
        for (const [slotKey, isOpen] of Object.entries(slotsObj)) {
          const slotVal = parseInt(slotKey, 10);
          if (!Number.isInteger(slotVal) || slotVal < 0 || slotVal > 8) continue;
          stmts.push(
            env.DB.prepare(
              `INSERT INTO slot_settings (device_id, day, slot_value, is_open) VALUES (?, ?, ?, ?)`
            ).bind(deviceId, day, slotVal, isOpen ? 1 : 0)
          );
        }
      }

      await env.DB.batch(stmts);
      return jsonResponse({ ok: true });
    }

    // 8. GET /api/admin/export
    if (method === 'GET' && path === 'admin/export') {
      const { results } = await env.DB.prepare(
        `SELECT id, date, device_id, slot_indexes, student_class, student_name, student_phone, status, operator_ta, created_at
         FROM bookings
         ORDER BY date DESC, id DESC`
      ).all();

      const csvEscape = (val) => {
        const str = String(val ?? '');
        if (str.includes(',') || str.includes('"') || str.includes('\n')) {
          return `"${str.replace(/"/g, '""')}"`;
        }
        return str;
      };

      const header = ['預約編號', '預約日期', '設備名稱', '預約時段', '班級', '姓名', '聯絡電話', '審核狀態', '負責TA', '建立時間'];
      const lines = [header.join(',')];

      for (const row of results || []) {
        let slotIndexes = [];
        try {
          slotIndexes = JSON.parse(row.slot_indexes);
        } catch {
          slotIndexes = [];
        }
        const phone = normalizePhone(row.student_phone);
        lines.push(
          [
            row.id,
            row.date,
            VALID_DEVICES[row.device_id] || row.device_id,
            getMergedTimeLabel(slotIndexes),
            row.student_class,
            row.student_name,
            `="${phone}"`,
            STATUS_ZH[row.status] || row.status,
            row.operator_ta || '',
            row.created_at || ''
          ]
            .map(csvEscape)
            .join(',')
        );
      }

      const bom = '\uFEFF';
      const todayStr = getTaiwanDateStr(0);
      return new Response(bom + lines.join('\r\n'), {
        status: 200,
        headers: {
          'Content-Type': 'text/csv; charset=utf-8',
          'Content-Disposition': `attachment; filename="vcd-bookings-${todayStr}.csv"`,
          'Cache-Control': 'no-store'
        }
      });
    }

    return jsonResponse({ error: '找不到對應的 API 路徑' }, 404);
  } catch (err) {
    console.error('API Error:', err);
    return jsonResponse({ error: err.message || '伺服器內部錯誤' }, 500);
  }
}

export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);
    if (url.pathname.startsWith('/api/')) {
      return handleApi(request, env, ctx);
    }
    return env.ASSETS.fetch(request);
  }
};
