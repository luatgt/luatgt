(function () {
  'use strict';

  const categories = { moto: 'Mô tô', oto: 'Ô tô' };
  const maxBytes = 100 * 1024 * 1024;
  const uploadRetryMs = 10 * 60 * 1000;
  const downloadLinkRetryMs = 45 * 1000;
  const contentTypes = new Map([
    ['pdf', 'application/pdf'],
    ['doc', 'application/msword'],
    ['docx', 'application/vnd.openxmlformats-officedocument.wordprocessingml.document'],
    ['xls', 'application/vnd.ms-excel'],
    ['xlsx', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet'],
    ['ppt', 'application/vnd.ms-powerpoint'],
    ['pptx', 'application/vnd.openxmlformats-officedocument.presentationml.presentation']
  ]);

  function httpsLink(value) {
    try {
      const url = new URL(String(value || '').trim());
      if (url.protocol === 'https:' && !url.username && !url.password && url.href.length <= 2000) {
        return url.href;
      }
    } catch (_) {
      return '';
    }
    return '';
  }

  function element(tag, text, className) {
    const node = document.createElement(tag);
    if (text) node.textContent = text;
    if (className) node.className = className;
    return node;
  }

  function sortedRecords(snapshot) {
    return snapshot.docs.map(doc => ({ ...doc.data(), id: doc.id })).sort((a, b) => {
      const aTime = a.updatedAt?.toMillis?.() || 0;
      const bTime = b.updatedAt?.toMillis?.() || 0;
      return bTime - aTime || a.title.localeCompare(b.title, 'vi');
    });
  }

  function downloadLink(record, className, label = 'Tải xuống') {
    const href = httpsLink(record.fileUrl);
    if (!href) return null;
    const link = element('a', label, className);
    link.href = href;
    link.target = '_blank';
    link.rel = 'noopener noreferrer';
    if (record.fileName || new URL(href).origin === window.location.origin) {
      link.download = record.fileName || '';
    }
    return link;
  }

  function fileDetails(record) {
    const size = record.fileSize;
    if (!record.fileName || !size) return record.fileName || 'Liên kết tải';
    const amount = size >= 1024 * 1024
      ? `${(size / (1024 * 1024)).toLocaleString('vi-VN', { maximumFractionDigits: 1 })} MB`
      : `${Math.max(1, Math.round(size / 1024))} KB`;
    return `${record.fileName} · ${amount}`;
  }

  function connectStudent({ db, ensureAuth, panel, trigger }) {
    const filters = [...panel.querySelectorAll('[data-study-category]')];
    const status = panel.querySelector('[data-study-list-status]');
    const list = panel.querySelector('[data-study-list]');
    let category = 'moto';
    let records = null;
    let loadVersion = 0;

    function render() {
      for (const filter of filters) {
        filter.setAttribute('aria-pressed', String(filter.dataset.studyCategory === category));
      }
      if (!records) return;
      const entries = records.filter(record => record.published === true && record.category === category);
      status.textContent = entries.length ? '' : `Chưa có tài liệu ôn tập ${categories[category]}.`;
      list.replaceChildren(...entries.map(record => {
        const item = element('li', '', 'study-library-item');
        const info = element('div', '', 'study-library-info');
        info.append(element('h4', record.title));
        if (record.description) info.append(element('p', record.description));
        info.append(element('small', fileDetails(record)));
        item.append(info);
        const link = downloadLink(record, 'study-library-download');
        item.append(link || element('span', 'Liên kết chưa sẵn sàng', 'study-library-unavailable'));
        return item;
      }));
    }

    for (const filter of filters) {
      filter.addEventListener('click', () => {
        category = filter.dataset.studyCategory;
        render();
      });
    }

    return async function toggle() {
      const version = ++loadVersion;
      panel.hidden = !panel.hidden;
      trigger.setAttribute('aria-expanded', String(!panel.hidden));
      records = null;
      list.replaceChildren();
      if (panel.hidden) return;
      status.textContent = 'Đang tải tài liệu…';
      panel.scrollIntoView({ block: 'nearest' });
      try {
        if (!await ensureAuth()) throw new Error('auth');
        if (version !== loadVersion) return;
        const snapshot = await db.collection('studyMaterials').where('published', '==', true).get({ source: 'server' });
        if (version !== loadVersion) return;
        records = sortedRecords(snapshot);
        render();
      } catch (error) {
        if (version !== loadVersion) return;
        status.textContent = error.code === 'permission-denied'
          ? 'Chưa có quyền xem tài liệu. Vui lòng báo quản trị viên.'
          : 'Không tải được tài liệu. Vui lòng đóng mục này và mở lại.';
      }
    };
  }

  function storagePathIsValid(id, path) {
    return path.startsWith(`study-materials/${id}/`)
      && /^study-materials\/[A-Za-z0-9]{20}\/[A-Za-z0-9]{20}\.[a-z0-9]+$/.test(path)
      && contentTypes.has(path.split('.').pop());
  }

  function uploadDetails(file) {
    const extension = file.name.split('.').pop().toLowerCase();
    const contentType = contentTypes.get(extension);
    if (!contentType || !file.name.includes('.')) {
      throw new Error('Hãy chọn tệp PDF, Word, Excel hoặc PowerPoint.');
    }
    if (file.size <= 0 || file.size > maxBytes) {
      throw new Error('Tệp phải có nội dung và dung lượng tối đa 100 MB.');
    }
    const base = file.name.slice(0, -(extension.length + 1))
      .replace(/[\u0000-\u001f\u007f]/g, '').slice(0, 170).replace(/[\ud800-\udbff]$/, '');
    const fileName = `${base || 'tai-lieu'}.${extension}`;
    const encodedName = encodeURIComponent(fileName).replace(/['()*]/g, letter => '%' + letter.charCodeAt(0).toString(16));
    return {
      extension,
      fileName,
      metadata: {
        contentType,
        contentDisposition: `attachment; filename="tai-lieu.${extension}"; filename*=UTF-8''${encodedName}`
      }
    };
  }

  function adminError(error) {
    const code = error?.code;
    const messages = {
      'permission-denied': 'Kiểm tra Firestore → Rules của danh mục studyMaterials và tài khoản admin đang đăng nhập.',
      'storage/unauthenticated': 'Phiên admin đã hết. Vui lòng đăng nhập lại.',
      'storage/unauthorized': 'Kiểm tra Firebase → Storage → Rules trên đúng bucket và đăng nhập lại bằng tài khoản admin.',
      'storage/no-default-bucket': 'Thiếu storageBucket trong cấu hình Firebase của admin.html.',
      'storage/bucket-not-found': 'Đối chiếu storageBucket trong admin.html với tên kho tại Firebase → Storage → Files.',
      'storage/project-not-found': 'Kiểm tra dự án Firebase đã cấu hình trong admin.html.',
      'storage/quota-exceeded': 'Kiểm tra gói Blaze và hạn mức sử dụng Firebase Storage. Bạn có thể chọn Dùng liên kết HTTPS.',
      'storage/retry-limit-exceeded': navigator.onLine === false
        ? 'Thiết bị đang ngoại tuyến. Kết nối mạng rồi thử lại.'
        : 'Firebase Storage phản hồi quá thời gian. Nếu lỗi lặp lại, kiểm tra bucket và gói Blaze trong Firebase Console hoặc chọn Dùng liên kết HTTPS.',
      'storage/invalid-checksum': 'Tệp nhận được không khớp với bản trên máy. Hãy thử tải lại tệp.',
      'storage/unknown': 'Kiểm tra trạng thái của bucket trong Firebase Console hoặc chọn Dùng liên kết HTTPS.',
      'unavailable': 'Không kết nối được với Firestore. Hãy thử lại khi có mạng.'
    };
    if (Object.hasOwn(messages, code)) return `${messages[code]} (${code})`;
    if (typeof code === 'string') return `Firebase không hoàn tất thao tác. (${code})`;
    return error?.message || 'Vui lòng thử lại.';
  }

  function createAdminStore(db, storage, timestamp) {
    const collection = db.collection('studyMaterials');

    async function removeObject(id, path) {
      if (!storagePathIsValid(id, path)) throw new Error('Đường dẫn tệp lưu không hợp lệ.');
      try {
        await storage().ref(path).delete();
      } catch (error) {
        if (error.code !== 'storage/object-not-found') throw error;
      }
    }

    async function write(ref, expected, getChanges) {
      return db.runTransaction(async transaction => {
        const snapshot = await transaction.get(ref);
        const current = snapshot.exists ? snapshot.data() : null;
        if ((current?.revision ?? null) !== (expected?.revision ?? null)) {
          throw new Error('Tài liệu vừa thay đổi ở phiên khác. Hãy làm mới và mở lại tài liệu.');
        }
        const changes = getChanges(current);
        const update = { ...changes, updatedAt: timestamp(), revision: (current?.revision || 0) + 1 };
        if (current) transaction.update(ref, update);
        else transaction.set(ref, { ...update, createdAt: timestamp() });
        return { ...current, ...update, id: ref.id };
      });
    }

    async function cleanOldFiles(record) {
      const paths = record.cleanupPaths;
      if (!paths.length) return true;
      const resolved = await Promise.allSettled(paths.map(path => removeObject(record.id, path)));
      const cleaned = new Set(paths.filter((_, index) => resolved[index].status === 'fulfilled'));
      if (!cleaned.size) return false;
      const ref = collection.doc(record.id);
      await db.runTransaction(async transaction => {
        const snapshot = await transaction.get(ref);
        if (!snapshot.exists || snapshot.data().deleting) return;
        const current = snapshot.data();
        const remaining = current.cleanupPaths.filter(path => !cleaned.has(path));
        if (remaining.length !== current.cleanupPaths.length) {
          transaction.update(ref, { cleanupPaths: remaining, revision: current.revision + 1, updatedAt: timestamp() });
        }
      });
      return cleaned.size === paths.length;
    }

    async function save(id, current, metadata, file, url, onStatus) {
      const ref = collection.doc(id);
      let step = '';
      let newPath = '';
      let commitStarted = false;
      let source = { fileUrl: url, fileName: '', fileSize: 0, storagePath: '' };
      let saved;
      try {
        if (file) {
          const details = uploadDetails(file);
          step = 'upload';
          const client = storage();
          client.setMaxUploadRetryTime(uploadRetryMs);
          client.setMaxOperationRetryTime(downloadLinkRetryMs);
          newPath = `study-materials/${ref.id}/${collection.doc().id}.${details.extension}`;
          const fileRef = client.ref(newPath);
          onStatus('Đang tải tệp lên… 0%');
          const task = fileRef.put(file, details.metadata);
          let allBytesSent = false;
          task.on('state_changed', snapshot => {
            allBytesSent = snapshot.bytesTransferred === file.size;
            const percent = Math.floor(snapshot.bytesTransferred * 100 / file.size);
            onStatus(`Đang tải tệp lên… ${percent}%`);
          });
          let uploadedRef;
          try {
            uploadedRef = (await task).ref;
          } catch (error) {
            if (error.code !== 'storage/retry-limit-exceeded' || !allBytesSent) throw error;
            // Kiểm tra liên kết của đúng tệp nếu đã gửi hết dữ liệu nhưng mất phản hồi.
            uploadedRef = fileRef;
          }
          step = 'link';
          onStatus('Đang lấy liên kết tải xuống…');
          const fileUrl = httpsLink(await uploadedRef.getDownloadURL());
          if (!fileUrl) throw new Error('Chưa lấy được liên kết tải tệp.');
          source = { fileUrl, fileName: details.fileName, fileSize: file.size, storagePath: newPath };
        } else if (!url && current?.storagePath) {
          const { fileUrl, fileName, fileSize, storagePath } = current;
          source = { fileUrl, fileName, fileSize, storagePath };
        }
        if (!httpsLink(source.fileUrl)) throw new Error('Hãy chọn tệp hoặc nhập liên kết tải HTTPS.');
        step = 'catalog';
        onStatus('Đang lưu vào danh mục…');
        commitStarted = true;
        saved = await write(ref, current, latest => {
          if (latest?.deleting) throw new Error('Tài liệu đang chờ xóa.');
          const cleanupPaths = [...(latest?.cleanupPaths || [])];
          if (latest?.storagePath && latest.storagePath !== source.storagePath) cleanupPaths.push(latest.storagePath);
          return { ...metadata, ...source, cleanupPaths, deleting: false };
        });
      } catch (error) {
        if (commitStarted || newPath) {
          try {
            // Đọc từ máy chủ trước khi dọn, phòng trường hợp commit đã thành công nhưng mất kết nối.
            const result = commitStarted ? await ref.get({ source: 'server' }) : null;
            const existing = result?.exists ? result.data() : null;
            const desired = { ...metadata, ...source };
            if (existing && !existing.deleting && Object.entries(desired).every(([key, value]) => existing[key] === value)) {
              saved = { ...existing, id: ref.id };
            } else if (newPath && existing?.storagePath !== newPath && !existing?.cleanupPaths?.includes(newPath)) {
              await removeObject(ref.id, newPath);
            }
          } catch (_) {
            // Giữ tệp nếu chưa biết chắc Firestore có đang sử dụng tệp hay không.
          }
        }
        if (!saved) {
          const steps = {
            upload: 'Lỗi ở bước tải tệp lên Firebase Storage.',
            link: 'Lỗi ở bước lấy liên kết tải xuống từ Firebase Storage.',
            catalog: 'Lỗi ở bước lưu danh mục trong Firestore.'
          };
          if (!step) throw error;
          throw new Error(`${steps[step]} ${adminError(error)}`, { cause: error });
        }
      }
      try {
        return await cleanOldFiles(saved);
      } catch (_) {
        return false;
      }
    }

    async function remove(record) {
      const ref = collection.doc(record.id);
      const marked = record.deleting ? record : await write(ref, record, () => ({ deleting: true, published: false }));
      for (const path of [...new Set([marked.storagePath, ...marked.cleanupPaths].filter(Boolean))]) {
        await removeObject(record.id, path);
      }
      await db.runTransaction(async transaction => {
        const snapshot = await transaction.get(ref);
        if (snapshot.exists && snapshot.data().deleting) transaction.delete(ref);
      });
    }

    return { collection, save, remove, cleanOldFiles };
  }

  function connectAdmin({ db, storage, timestamp, panel, isAdmin, confirm, notify }) {
    const store = createAdminStore(db, storage, timestamp);
    const byId = id => panel.querySelector('#' + id);
    const form = byId('studyAdminForm');
    const fields = byId('studyAdminFields');
    const title = byId('studyAdminTitle');
    const description = byId('studyAdminDescription');
    const category = byId('studyAdminCategory');
    const source = byId('studyAdminSource');
    const link = byId('studyAdminUrl');
    const file = byId('studyAdminFile');
    const publish = byId('studyAdminPublish');
    const categoryFilter = byId('studyAdminFilter');
    const status = byId('studyAdminListStatus');
    const feedback = byId('studyAdminFeedback');
    const list = byId('studyAdminList');
    let records = [];
    let editing = null;
    let editorId = '';
    let busy = false;
    let loadVersion = 0;

    function updateSource() {
      const useLink = source.value === 'link';
      byId('studyAdminLinkGroup').hidden = !useLink;
      byId('studyAdminFileGroup').hidden = useLink;
      link.disabled = !useLink;
      file.disabled = useLink;
      link.required = useLink;
      file.required = !useLink && !editing?.storagePath;
      const note = byId('studyAdminCurrentFile');
      note.textContent = editing?.storagePath ? `Tệp hiện tại: ${editing.fileName}. Để trống để giữ tệp này.` : '';
    }

    function openEditor(record = null) {
      editing = record;
      editorId = record?.id || store.collection.doc().id;
      form.reset();
      title.value = record?.title || '';
      description.value = record?.description || '';
      category.value = record?.category || (categoryFilter.value === 'all' ? 'moto' : categoryFilter.value);
      source.value = record && !record.storagePath ? 'link' : 'file';
      link.value = source.value === 'link' ? record.fileUrl : '';
      publish.checked = record ? record.published : true;
      feedback.textContent = '';
      byId('studyAdminFormHeading').textContent = record ? 'Sửa tài liệu' : 'Thêm tài liệu';
      updateSource();
      form.hidden = false;
      title.focus();
    }

    function actionButton(label, action, id, className = 'btn btn-outline btn-sm') {
      const button = element('button', label, className);
      button.type = 'button';
      button.dataset.studyAction = action;
      button.dataset.studyId = id;
      button.disabled = busy;
      return button;
    }

    function render() {
      if (!isAdmin()) return;
      const visible = records.filter(record => categoryFilter.value === 'all' || categoryFilter.value === record.category);
      status.textContent = visible.length ? '' : 'Chưa có tài liệu trong nhóm này.';
      list.replaceChildren(...visible.map(record => {
        const row = element('li', '', 'study-admin-entry');
        const info = element('div', '', 'study-admin-info');
        info.append(element('strong', record.title));
        const visibility = record.deleting ? 'Chờ xóa tệp' : record.published ? 'Đang hiển thị' : 'Đang ẩn';
        info.append(element('small', `${categories[record.category]} · ${visibility} · ${fileDetails(record)}`));
        if (record.description) info.append(element('p', record.description));
        const actions = element('div', '', 'study-admin-actions');
        if (record.deleting) {
          actions.append(actionButton('Thử xóa lại', 'remove', record.id, 'btn btn-danger btn-sm'));
        } else {
          const preview = downloadLink(record, 'btn btn-outline btn-sm', 'Mở tệp');
          if (preview) actions.append(preview);
          if (record.cleanupPaths.length) actions.append(actionButton('Dọn tệp cũ', 'clean', record.id));
          actions.append(actionButton('Sửa', 'edit', record.id),
            actionButton('Xóa', 'remove', record.id, 'btn btn-danger btn-sm'));
        }
        row.append(info, actions);
        return row;
      }));
    }

    async function refresh() {
      const version = ++loadVersion;
      if (!isAdmin()) {
        records = [];
        list.replaceChildren();
        status.textContent = 'Hãy đăng nhập bằng tài khoản quản trị để xem danh mục.';
        return;
      }
      status.textContent = 'Đang tải danh mục…';
      try {
        const snapshot = await store.collection.get({ source: 'server' });
        if (version !== loadVersion) return;
        records = sortedRecords(snapshot);
        render();
      } catch (error) {
        if (version !== loadVersion) return;
        records = [];
        list.replaceChildren();
        status.textContent = 'Không tải được danh mục. ' + adminError(error);
      }
    }

    function setBusy(value) {
      busy = value;
      fields.disabled = value;
      for (const button of panel.querySelectorAll('button[data-study-action]')) button.disabled = value;
    }

    source.addEventListener('change', updateSource);
    categoryFilter.addEventListener('change', render);
    panel.addEventListener('click', async event => {
      const button = event.target.closest('button[data-study-action]');
      if (!button || busy || !isAdmin()) return;
      const action = button.dataset.studyAction;
      if (action === 'refresh') return refresh();
      if (action === 'add') return openEditor();
      if (action === 'cancel') {
        form.hidden = true;
        editing = null;
        byId('studyAdminAdd').focus();
        return;
      }
      const record = records.find(item => item.id === button.dataset.studyId);
      if (!record) return;
      if (action === 'edit') return openEditor(record);
      setBusy(true);
      try {
        if (action === 'clean') {
          const complete = await store.cleanOldFiles(record);
          notify(complete ? 'Đã dọn tệp cũ.' : 'Còn tệp cũ chưa xóa được. Vui lòng thử lại.', complete ? 'success' : 'warning');
        } else if (action === 'remove') {
          if (!record.deleting && !await confirm('Xóa tài liệu', `Xóa “${record.title}” khỏi danh mục?`)) return;
          if (editing?.id === record.id) {
            editing = null;
            form.hidden = true;
          }
          await store.remove(record);
          notify('Đã xóa tài liệu.', 'success');
        }
        await refresh();
      } catch (error) {
        notify('Không hoàn tất thao tác. ' + adminError(error), 'error');
        await refresh();
      } finally {
        setBusy(false);
      }
    });

    form.addEventListener('submit', async event => {
      event.preventDefault();
      if (busy || !isAdmin()) return;
      const metadata = {
        title: title.value.trim(),
        description: description.value.trim(),
        category: category.value,
        published: publish.checked
      };
      const usingLink = source.value === 'link';
      const url = usingLink ? httpsLink(link.value) : '';
      const selectedFile = usingLink ? null : file.files[0];
      if (!metadata.title || !Object.hasOwn(categories, metadata.category) || (usingLink && !url)) {
        feedback.textContent = 'Hãy nhập tên tài liệu, chọn nhóm và dùng liên kết HTTPS hợp lệ.';
        return;
      }
      setBusy(true);
      feedback.textContent = 'Đang lưu…';
      try {
        const complete = await store.save(editorId, editing, metadata, selectedFile, url, message => {
          feedback.textContent = message;
        });
        notify(complete ? 'Đã lưu tài liệu.' : 'Đã lưu tài liệu. Bấm Dọn tệp cũ để thử xóa tệp trước đó.',
          complete ? 'success' : 'warning');
        form.hidden = true;
        editing = null;
        if (categoryFilter.value !== 'all') categoryFilter.value = metadata.category;
        await refresh();
      } catch (error) {
        feedback.textContent = 'Chưa lưu được. ' + adminError(error);
      } finally {
        setBusy(false);
        if (form.hidden) byId('studyAdminAdd').focus();
      }
    });

    return { refresh };
  }

  window.StudyMaterials = { connectStudent, connectAdmin };
})();
