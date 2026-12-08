(function () {
  'use strict';

  const guestKey = 'luatgtGuestVisit';
  const logoutKey = 'luatgtStudentLogout';
  const studentKeys = [
    'userType', 'studentCode', 'studentId', 'studentName', 'studentUnit',
    'studentObject', 'studentCourse', 'studentMaintenanceGeneration'
  ];
  const authRequests = new WeakMap();

  function error(code, message) {
    return Object.assign(new Error(message), { code });
  }

  function withDeadline(promise, milliseconds, timeoutMessage = 'Máy chủ phản hồi chậm. Vui lòng thử lại.') {
    let timer;
    const timeout = new Promise((_, reject) => {
      timer = setTimeout(() => reject(error('operation-timeout', timeoutMessage)), milliseconds);
    });
    return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
  }

  function message(err) {
    const code = String(err?.code || '').split('/').at(-1);
    if (code === 'operation-not-allowed') return 'Firebase chưa bật đăng nhập ẩn danh. Hãy bật Anonymous trong Firebase Authentication.';
    if (['resource-exhausted', 'quota-exceeded', 'too-many-requests'].includes(code)) return 'Firebase đang giới hạn lượt đọc, ghi hoặc xác thực. Hãy thử lại sau.';
    if (code === 'permission-denied') return 'Firebase từ chối quyền truy cập. Hãy kiểm tra Firestore Rules và trạng thái bảo trì.';
    if (['unavailable', 'network-request-failed', 'deadline-exceeded', 'offline'].includes(code)) return 'Chưa kết nối được máy chủ. Hãy kiểm tra mạng và thử lại.';
    return err?.message || 'Chưa thể hoàn tất thao tác.';
  }

  async function ensureAuth(auth) {
    if (!auth) throw error('unavailable', 'Firebase Auth chưa sẵn sàng.');
    if (auth.currentUser) return auth.currentUser;
    if (authRequests.has(auth)) return authRequests.get(auth);
    const request = (async () => {
      const restored = await new Promise((resolve, reject) => {
        const stop = auth.onAuthStateChanged(user => {
          clearTimeout(timer);
          stop();
          resolve(user);
        }, err => {
          clearTimeout(timer);
          stop();
          reject(err);
        });
        const timer = setTimeout(() => {
          stop();
          reject(error('deadline-exceeded', 'Chưa nhận phản hồi từ Firebase Auth.'));
        }, 12000);
      });
      return restored || auth.currentUser || (await auth.signInAnonymously()).user;
    })().finally(() => authRequests.delete(auth));
    authRequests.set(auth, request);
    return request;
  }

  function stateOf(snapshot) {
    const data = snapshot.exists ? snapshot.data() : {};
    return {
      enabled: data.enabled === true,
      generation: Number.isSafeInteger(data.generation) && data.generation >= 0 ? data.generation : 0
    };
  }

  function maintenanceRef(db) { return db.collection('systemConfig').doc('maintenance'); }

  function assertAvailable(state) {
    if (state.enabled) throw error('maintenance', 'Hệ thống đang bảo trì.');
    return state;
  }

  function watch(db, authenticate, onChange) {
    const observers = new Set();
    let state = { ready: false, enabled: false, generation: 0, error: null };
    let unsubscribe, retryTimer, stopped = false, backoff = 2000;

    function update(next) {
      state = next;
      for (const observer of observers) observer(state);
      onChange?.(state);
    }

    function fail(err) {
      if (stopped) return;
      unsubscribe?.();
      unsubscribe = null;
      update({ ...state, ready: false, error: err });
      clearTimeout(retryTimer);
      retryTimer = setTimeout(connect, backoff);
      backoff = Math.min(backoff * 2, 30000);
    }

    async function connect() {
      try {
        await authenticate();
        if (stopped) return;
        unsubscribe = maintenanceRef(db).onSnapshot({ includeMetadataChanges: true }, snapshot => {
          if (snapshot.metadata.hasPendingWrites) return;
          if (snapshot.metadata.fromCache) {
            if (state.ready) update({ ...state, ready: false, error: null });
            return;
          }
          backoff = 2000;
          update({ ...stateOf(snapshot), ready: true, error: null });
        }, fail);
      } catch (err) { fail(err); }
    }

    connect();
    return {
      get current() { return state; },
      async requireOpen() {
        if (state.ready) return assertAvailable(state);
        if (state.error) throw state.error;
        return assertAvailable(await new Promise((resolve, reject) => {
          const finish = next => {
            if (!next.ready && !next.error) return;
            observers.delete(finish);
            clearTimeout(timer);
            if (next.error) reject(next.error);
            else resolve(next);
          };
          observers.add(finish);
          const timer = setTimeout(() => {
            observers.delete(finish);
            reject(error('deadline-exceeded', 'Chưa xác nhận được trạng thái hệ thống.'));
          }, 12000);
        }));
      },
      stop() {
        stopped = true;
        unsubscribe?.();
        clearTimeout(retryTimer);
      }
    };
  }

  async function setMaintenance(db, enabled) {
    const ref = maintenanceRef(db);
    return db.runTransaction(async transaction => {
      const current = stateOf(await transaction.get(ref));
      if (current.enabled === enabled) return current;
      const stamp = firebase.firestore.FieldValue.serverTimestamp();
      const generation = current.generation + (enabled ? 1 : 0);
      transaction.set(ref, {
        enabled, generation, updatedAt: stamp, ...(enabled ? { enabledAt: stamp } : {})
      }, { merge: true });
      return { enabled, generation };
    });
  }

  async function startGuest(db, mode, generation) {
    const ref = db.collection('systemConfig').doc('guestCounter');
    const visit = await db.runTransaction(async transaction => {
      const snapshot = await transaction.get(ref);
      const count = snapshot.exists ? snapshot.data().count ?? 0 : 0;
      if (!Number.isSafeInteger(count) || count < 0 || count === Number.MAX_SAFE_INTEGER) {
        throw error('invalid-counter', 'Bộ đếm Thi thử không hợp lệ. Hãy báo quản trị viên.');
      }
      const number = count + 1;
      const fields = firebase.firestore.FieldValue;
      transaction.set(ref, { count: fields.increment(1), updatedAt: fields.serverTimestamp() }, { merge: true });
      return { number, generation, mode };
    });
    sessionStorage.setItem(guestKey, JSON.stringify(visit));
    return visit;
  }

  function guestVisit(mode) {
    try {
      const current = JSON.parse(sessionStorage.getItem(guestKey));
      return current?.mode === mode && Number.isSafeInteger(current.generation)
        && Number.isSafeInteger(current.number) && current.number > 0 ? current : null;
    } catch (_) { return null; }
  }

  function clearGuest() { sessionStorage.removeItem(guestKey); }

  function studentSession() {
    if (localStorage.getItem('userType') !== 'student') return null;
    const code = localStorage.getItem('studentCode');
    const id = localStorage.getItem('studentId') || code;
    const token = localStorage.getItem('sessionToken_' + id) || localStorage.getItem('sessionToken_' + code);
    const generation = Number(localStorage.getItem('studentMaintenanceGeneration') || 0);
    return id && token ? { id, code, token, generation } : null;
  }

  function rememberStudent(student, id, token, generation) {
    clearGuest();
    const values = {
      userType: 'student', studentId: id, studentCode: student.code || id,
      studentName: student.name || '', studentUnit: student.unit || '',
      studentObject: student.object || '', studentCourse: student.course || '',
      studentMaintenanceGeneration: generation
    };
    for (const [key, value] of Object.entries(values)) localStorage.setItem(key, value);
    for (const key of new Set([id, values.studentCode])) {
      localStorage.setItem('sessionToken_' + key, token);
      sessionStorage.setItem('sessionToken_' + key, token);
    }
  }

  function clearStudent(session) {
    if (!session) return;
    const current = studentSession();
    if (current?.id === session.id && current.token === session.token) {
      for (const key of studentKeys) localStorage.removeItem(key);
    }
    for (const id of new Set([session.id, session.code])) {
      for (const storage of [localStorage, sessionStorage]) {
        const key = 'sessionToken_' + id;
        if (storage.getItem(key) === session.token) storage.removeItem(key);
      }
    }
  }

  function sameStudentSession(session) {
    const current = studentSession();
    return Boolean(session && current?.id === session.id && current.token === session.token);
  }

  function watchStudentLogout(session, onLogout) {
    if (!session) return () => {};
    const marker = JSON.stringify([session.id, session.token]);
    function onStorage(event) {
      if (event.key === logoutKey && event.newValue === marker) onLogout();
    }
    function onPageShow(event) {
      if (event.persisted && !sameStudentSession(session)) onLogout();
    }
    window.addEventListener('storage', onStorage);
    window.addEventListener('pageshow', onPageShow);
    return () => {
      window.removeEventListener('storage', onStorage);
      window.removeEventListener('pageshow', onPageShow);
    };
  }

  async function logoutStudent(session, auth, db, cleanup) {
    const owned = sameStudentSession(session);
    const user = auth?.currentUser;
    const online = owned && navigator.onLine !== false;
    document.body.style.visibility = 'hidden';

    const pending = [];
    try { pending.push(Promise.resolve(cleanup?.(online))); }
    catch (err) { console.warn('Dừng theo dõi khi đăng xuất:', err.code || err.message); }
    clearStudent(session);
    if (owned) {
      try {
        localStorage.setItem(logoutKey, JSON.stringify([session.id, session.token]));
        localStorage.removeItem(logoutKey);
      } catch (err) { console.warn('Thông báo đăng xuất cho tab khác:', err.message); }
    }

    if (online && db) {
      pending.push(Promise.resolve().then(() => {
        const reference = db.collection('sessions').doc(session.id);
        return db.runTransaction(async transaction => {
          const record = await transaction.get(reference);
          if (record.exists && record.data().token === session.token) transaction.delete(reference);
        });
      }));
    }
    try {
      await withDeadline(Promise.allSettled(pending), 300).catch(() => {});
      if (owned && user?.isAnonymous && auth.currentUser === user && !studentSession() &&
          localStorage.getItem('userType') !== 'admin') {
        await withDeadline(Promise.resolve().then(() => auth.signOut()), 150).catch(() => {});
      }
    } finally {
      location.replace('index.html');
    }
  }

  function expired(session, state) {
    return state.ready && (state.enabled || Boolean(session && session.generation !== state.generation));
  }

  function leave(session, auth, cleanup) {
    if (session) clearStudent(session);
    clearGuest();
    document.body.style.visibility = 'hidden';
    cleanup?.();
    if (!studentSession() && auth?.currentUser?.isAnonymous) {
      // Xóa phiên ứng dụng ngay. Cho SDK một khoảng ngắn để kết thúc phiên ẩn danh.
      const signOut = auth.signOut().catch(() => {});
      void Promise.race([signOut, new Promise(resolve => setTimeout(resolve, 200))])
        .then(() => location.replace('index.html?maintenance=1'));
    } else {
      location.replace('index.html?maintenance=1');
    }
  }

  window.LuatgtAccess = Object.freeze({
    ensureAuth, watch, message, stateOf, assertAvailable, maintenanceRef, setMaintenance,
    startGuest, guestVisit, clearGuest, studentSession, rememberStudent, clearStudent, expired, leave,
    withDeadline, sameStudentSession, watchStudentLogout, logoutStudent
  });
}());
