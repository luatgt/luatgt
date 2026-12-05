function roomTimestampMillis(value) {
  if (typeof value?.toMillis === 'function') return value.toMillis();
  if (typeof value?.toDate === 'function') return value.toDate().getTime();
  return value == null || value === '' ? NaN : new Date(value).getTime();
}

function getRoomEntryStatus(room, now = Date.now()) {
  if (!room || room.status === 'closed') return 'closed';

  const startAt = roomTimestampMillis(room.startAt);
  const endAt = roomTimestampMillis(room.endAt);
  if (!Number.isFinite(startAt) || !Number.isFinite(endAt) || endAt <= startAt) return 'invalid';
  if (now >= endAt) return 'closed';
  if (room.status === 'scheduled' && now < startAt) return 'scheduled';
  if (room.status !== 'scheduled' && room.status !== 'open') return 'invalid';

  const manualOpenAt = room.status === 'open' && room.roomSignal?.type === 'room_opened'
    ? roomTimestampMillis(room.roomSignal.at)
    : NaN;
  const entryStart = Number.isFinite(manualOpenAt) ? manualOpenAt : startAt;
  const lateMinutes = Number(room.lateEntryMinutes);
  if (lateMinutes > 0 && now > entryStart + lateMinutes * 60000) return 'late';
  return 'open';
}

function matchesRoomEligibility(room, student) {
  const eligibility = room.eligibility;
  if (!eligibility || eligibility.type === 'all') return true;
  const value = student[eligibility.type];
  return Boolean(value) && Array.isArray(eligibility.values) && eligibility.values.includes(value);
}

const ROOM_ENTRY_MESSAGES = {
  closed: 'Phòng thi đã đóng hoặc hết giờ.',
  late: 'Đã hết thời gian cho phép vào thi muộn.',
  invalid: 'Lịch phòng thi chưa hợp lệ. Vui lòng liên hệ giám thị.'
};
