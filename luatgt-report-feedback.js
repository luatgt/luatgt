(function () {
  'use strict';

  const codeFormat = /^BL-[0-9a-f]{40}$/;
  const dateFormat = new Intl.DateTimeFormat('vi-VN', {
    timeZone: 'Asia/Ho_Chi_Minh', dateStyle: 'short', timeStyle: 'short'
  });

  function createCode() {
    const bytes = crypto.getRandomValues(new Uint8Array(20));
    return 'BL-' + Array.from(bytes, byte => byte.toString(16).padStart(2, '0')).join('');
  }

  function errorMessage(error) {
    const code = String(error?.code || '').split('/').pop();
    if (code === 'resource-exhausted' || /quota exceeded/i.test(error?.message || '')) {
      return 'Firestore đang hết hạn mức. Hãy mở lại mục này sau.';
    }
    if (code === 'permission-denied') return 'Chưa được cấp quyền tải phản hồi. Hãy báo quản trị viên kiểm tra Firestore Rules.';
    if (code === 'maintenance') return 'Hệ thống đang bảo trì.';
    return 'Chưa tải được phản hồi. Hãy thử lại khi kết nối ổn định.';
  }

  function buildDialog() {
    const style = document.createElement('style');
    style.textContent = `
      #questionReportFeedbackDialog {
        box-sizing: border-box; width: min(620px, calc(100% - 24px)); max-height: calc(100% - 24px);
        margin: auto; padding: 18px; overflow: auto; background: #fff; color: #1d3557;
        border: 1px solid #d4dce5; border-radius: 14px;
      }
      #questionReportFeedbackDialog::backdrop { background: rgba(15, 23, 42, .58); }
      #questionReportFeedbackDialog h2 { margin: 0; font-size: 19px; }
      #questionReportFeedbackDialog label { font-size: 14px; font-weight: 600; }
      #questionReportFeedbackDialog button, #questionReportFeedbackDialog input {
        box-sizing: border-box; font: inherit; font-size: 14px; border: 1px solid #a5b5c6;
        border-radius: 8px; padding: 8px 10px;
      }
      #questionReportFeedbackDialog input { width: 100%; margin: 5px 0; }
      #questionReportFeedbackDialog button { color: #1d3557; background: #eef4fa; cursor: pointer; }
      #questionReportFeedbackDialog button:disabled { opacity: .55; cursor: default; }
      .question-feedback-heading, .question-feedback-actions { display: flex; align-items: center; flex-wrap: wrap; gap: 8px; }
      .question-feedback-heading { justify-content: space-between; margin-bottom: 12px; }
      .question-feedback-actions { justify-content: flex-end; }
      .question-feedback-status { margin: 10px 0; font-size: 14px; }
      .question-feedback-item { padding: 10px 0; border-top: 1px solid #d4dce5; overflow-wrap: anywhere; }
      .question-feedback-item h3 { font-size: 15px; margin: 0 0 4px; }
      .question-feedback-item small { color: #486078; }
      .question-feedback-item p { white-space: pre-wrap; margin: 6px 0; font-size: 14px; line-height: 1.45; }
    `;
    document.head.appendChild(style);
    const dialog = document.createElement('dialog');
    dialog.id = 'questionReportFeedbackDialog';
    dialog.setAttribute('aria-labelledby', 'questionReportFeedbackTitle');
    dialog.innerHTML = `
      <div class="question-feedback-heading">
        <h2 id="questionReportFeedbackTitle">Phản hồi báo lỗi</h2>
        <button type="button" data-feedback-close>Đóng</button>
      </div>
      <form>
        <label for="questionReportLookupCode">Mã tra cứu đã lưu</label>
        <input id="questionReportLookupCode" placeholder="Dán mã nếu bạn đổi thiết bị"
               autocomplete="off" autocapitalize="off" spellcheck="false" maxlength="43">
        <div class="question-feedback-actions">
          <button type="submit">Tra cứu mã</button>
          <button type="button" data-feedback-refresh>Tải lại</button>
        </div>
      </form>
      <p class="question-feedback-status" role="status"></p>
      <div data-feedback-items></div>
    `;
    document.body.appendChild(dialog);
    return dialog;
  }

  function renderItem(item) {
    const article = document.createElement('article');
    article.className = 'question-feedback-item';
    const heading = document.createElement('h3');
    const state = document.createElement('small');
    const question = item.questionNumber ? ` · Câu ${item.questionNumber} trong bài` : '';
    const bank = item.bankOrder ? ` · Câu số ${item.bankOrder} của ngân hàng` : '';
    heading.textContent = (item.setName || 'Báo lỗi câu hỏi') + question + bank;
    const repliedAt = item.repliedAt?.toMillis?.();
    if (Number.isFinite(repliedAt)) {
      state.textContent = `Đã phản hồi · ${dateFormat.format(repliedAt)}`;
    } else {
      state.textContent = item.failed ? 'Chưa tải được phản hồi' : 'Chưa có phản hồi';
    }
    article.append(heading, state);
    if (item.message) {
      const message = document.createElement('p');
      message.textContent = item.message;
      article.appendChild(message);
    }
    if (codeFormat.test(item.id)) {
      const code = document.createElement('p');
      code.textContent = `Mã tra cứu ${item.id}`;
      article.appendChild(code);
    }
    return article;
  }

  function connect({ trigger, scope, getContext }) {
    const storagePrefix = 'luatgtReportReceipt:' + encodeURIComponent(scope) + ':';
    const memory = new Map();
    let dialog;

    function receipts() {
      const saved = new Map(memory);
      try {
        for (const key of Object.keys(localStorage)) {
          if (!key.startsWith(storagePrefix)) continue;
          const id = key.slice(storagePrefix.length);
          if (codeFormat.test(id)) saved.set(id, JSON.parse(localStorage.getItem(key)));
        }
      } catch (_) { /* Vẫn tra cứu được bằng mã khi trình duyệt chặn lưu. */ }
      return saved;
    }

    function remember(id, receipt) {
      if (!codeFormat.test(id)) return;
      memory.set(id, receipt);
      try {
        localStorage.setItem(storagePrefix + id, JSON.stringify(receipt));
      } catch (_) { /* Người báo có thể sao chép mã để dùng sau. */ }
    }

    function close() {
      trigger.hidden = true;
      if (dialog?.open) dialog.close();
    }

    function bindDialog() {
      dialog = buildDialog();
      const form = dialog.querySelector('form');
      const input = form.querySelector('input');
      const lookup = form.querySelector('button[type=submit]');
      const refresh = form.querySelector('[data-feedback-refresh]');
      const status = dialog.querySelector('[role=status]');
      const items = dialog.querySelector('[data-feedback-items]');

      async function load(code = '') {
        if (refresh.disabled) return;
        const saved = receipts();
        if (code && !saved.has(code)) saved.set(code, {});
        lookup.disabled = refresh.disabled = true;
        items.replaceChildren();
        status.textContent = 'Đang tải phản hồi…';
        try {
          const { db, user } = await getContext();
          const replies = db.collection('questionReportReplies');
          const own = await replies.where('reporterUid', '==', user.uid).get({ source: 'server' });
          const found = new Map(own.docs.map(doc => [doc.id, doc.data()]));
          const missing = Array.from(saved).filter(([id, receipt]) =>
            !found.has(id) && (id === code || receipt?.reporterUid !== user.uid));
          const checks = await Promise.allSettled(missing.map(([id]) => replies.doc(id).get({ source: 'server' })));
          const failures = new Map();
          checks.forEach((check, index) => {
            const [id] = missing[index];
            if (check.status === 'rejected') failures.set(id, check.reason);
            else if (check.value.exists) found.set(id, check.value.data());
          });
          if (code && !failures.has(code)) {
            const reply = found.get(code);
            remember(code, reply ? {
              reporterUid: reply.reporterUid, setName: reply.setName,
              questionNumber: reply.questionNumber, bankOrder: reply.bankOrder
            } : saved.get(code));
          }
          const results = Array.from(found, ([id, reply]) => ({ ...reply, id }));
          for (const [id, receipt] of saved) {
            if (!found.has(id)) results.push({ ...receipt, id, failed: failures.has(id) });
          }
          const timestamp = item => item.repliedAt?.toMillis?.() || item.sentAt || 0;
          results.sort((first, second) => timestamp(second) - timestamp(first));
          items.replaceChildren(...results.map(renderItem));
          if (code && found.has(code)) status.textContent = 'Đã tìm thấy phản hồi cho mã này.';
          else if (code && !failures.has(code)) status.textContent = 'Chưa có phản hồi cho mã này.';
          else if (failures.size) status.textContent = errorMessage(failures.values().next().value);
          else status.textContent = results.length ? '' : 'Bạn chưa có phản hồi báo lỗi.';
        } catch (error) {
          status.textContent = errorMessage(error);
          items.replaceChildren(...Array.from(saved, ([id, receipt]) => renderItem({ ...receipt, id, failed: true })));
        } finally {
          lookup.disabled = refresh.disabled = false;
        }
      }

      dialog.querySelector('[data-feedback-close]').addEventListener('click', () => dialog.close());
      form.addEventListener('submit', event => {
        event.preventDefault();
        const code = input.value.trim().toLowerCase().replace(/^bl-/, 'BL-');
        if (!codeFormat.test(code)) {
          status.textContent = 'Hãy nhập đầy đủ mã tra cứu bắt đầu bằng BL-.';
          input.focus();
          return;
        }
        void load(code);
      });
      refresh.addEventListener('click', () => void load());
      return load;
    }

    let load;
    trigger.addEventListener('click', () => {
      if (!dialog) load = bindDialog();
      if (dialog.open) return;
      dialog.showModal();
      void load();
    });
    trigger.hidden = false;
    return { remember, close };
  }

  window.LuatgtReportFeedback = Object.freeze({ createCode, connect });
}());
