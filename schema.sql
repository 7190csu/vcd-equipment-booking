-- 視傳系設備預約系統 Cloudflare D1 資料表結構

CREATE TABLE IF NOT EXISTS bookings (
  id TEXT PRIMARY KEY,
  date TEXT NOT NULL,
  device_id TEXT NOT NULL,
  slot_indexes TEXT NOT NULL,
  student_class TEXT NOT NULL,
  student_name TEXT NOT NULL,
  student_phone TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'pending',
  operator_ta TEXT NOT NULL DEFAULT '',
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE INDEX IF NOT EXISTS idx_bookings_date_device
  ON bookings (date, device_id);

CREATE INDEX IF NOT EXISTS idx_bookings_status
  ON bookings (status);

CREATE TABLE IF NOT EXISTS slot_settings (
  device_id TEXT NOT NULL,
  day INTEGER NOT NULL,
  slot_value INTEGER NOT NULL,
  is_open INTEGER NOT NULL DEFAULT 1,
  PRIMARY KEY (device_id, day, slot_value)
);
