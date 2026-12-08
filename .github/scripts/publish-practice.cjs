const fs = require('node:fs/promises');
const path = require('node:path');
const vm = require('node:vm');
const { createHash } = require('node:crypto');

function section(source, beginning, end) {
    const first = source.indexOf(beginning);
    const last = source.indexOf(end, first + beginning.length);
    if (first < 0 || last < 0) throw new Error('Không tìm thấy phần xuất JSON trong admin.html: ' + beginning);
    return source.slice(first, last);
}

function documentReader(ref) {
    return { id: ref.id, get: () => ref.get(), collection: name => collectionReader(ref.collection(name)) };
}

function collectionReader(ref) {
    return {
        doc: id => documentReader(ref.doc(id)),
        get: () => ref.get(),
        where: (...args) => ({ get: () => ref.where(...args).get() })
    };
}

function exporter(source, db, url) {
    // Dùng đúng phần kiểm tra và chuyển đổi dữ liệu của nút Xuất JSON trong Admin.
    const grading = section(source, 'const EXAM_POINT_SCALE = 10;', '</script>');
    const paperCode = section(source, 'const ExamPapers = (() => {', '\n})();') + '\n})();';
    const bankCode = section(source, 'function publicPracticeQuestion(', 'async function downloadPracticeExport(');
    return vm.runInNewContext(
        [grading, paperCode, bankCode, 'readPublicPracticeSet'].join('\n'),
        { db: { collection: name => collectionReader(db.collection(name)) }, URL, location: { href: url } },
        { filename: 'admin-public-practice-export.js' }
    );
}

function timestamp(value) {
    return value ? String(value.seconds) + '.' + String(value.nanoseconds) : '';
}

async function capture(db, ids) {
    const [release, ...sets] = await db.getAll(
        db.collection('systemConfig').doc('publicPracticeRelease'),
        ...ids.map(id => db.collection('questionSets').doc(id))
    );
    const key = createHash('sha256').update(JSON.stringify([
        1, timestamp(release.updateTime),
        ...sets.map(set => [set.id, timestamp(set.updateTime)])
    ])).digest('hex');
    return { key, sets };
}

async function currentPublicData(url) {
    try {
        const response = await fetch(url, { signal: AbortSignal.timeout(12000), cache: 'no-store' });
        if (response.ok) {
            const data = await response.json();
            if (data?.schemaVersion === 1 && Array.isArray(data.sets)) return data;
        }
    } catch (_) {
        // Lần xuất bản đầu hoặc GitHub Pages chưa phản hồi. Có thể tạo bản mới từ Firestore.
    }
    return null;
}

async function createPublication({ db, ids, url, source, previous, force = false }) {
    const start = await capture(db, ids);
    if (!force && previous?.publicationVersion === start.key) return { data: previous, changed: false };
    const exportSet = exporter(source, db, url);
    const sets = [];
    for (const document of start.sets) {
        if (!document.exists || document.get('status') !== 'active') continue;
        const set = { ...document.data(), id: document.id };
        try {
            sets.push(await exportSet(documentReader(document.ref), set, {}));
        } catch (error) {
            throw new Error('Xuất bộ ' + document.id + ' thất bại. Kiểm tra dữ liệu bộ đề hoặc hạn mức Firestore.', { cause: error });
        }
    }
    if ((await capture(db, ids)).key !== start.key) {
        throw new Error('Ngân hàng thay đổi trong lúc xuất. Bản đang công bố được giữ đến lần chạy kế tiếp.');
    }
    return { changed: true, data: {
        schemaVersion: 1, publishedAt: new Date().toISOString(), publicationVersion: start.key, sets
    } };
}

async function main() {
    const ids = [...new Set((process.env.PRACTICE_PUBLIC_SET_IDS || '').split(/[\s,]+/).filter(Boolean))].sort();
    if (!ids.length || ids.some(id => id.includes('/') || id === '.' || id === '..')) {
        throw new Error('Hãy cấu hình PRACTICE_PUBLIC_SET_IDS bằng các ID bộ đề được phép công khai.');
    }
    const credentials = process.env.FIREBASE_READER_JSON;
    if (!credentials) throw new Error('Thiếu secret FIREBASE_READER_JSON.');
    const { initializeApp, cert, deleteApp } = require('firebase-admin/app');
    const { getFirestore } = require('firebase-admin/firestore');
    const app = initializeApp({ credential: cert(JSON.parse(credentials)) });
    const [owner, repository] = process.env.GITHUB_REPOSITORY.split('/');
    const url = process.env.PRACTICE_PUBLIC_JSON_URL || ('https://' + owner + '.github.io/' + repository + '/on-luyen-data.json');
    try {
        const source = await fs.readFile('_site/admin.html', 'utf8');
        const previous = await currentPublicData(url);
        const event = process.env.GITHUB_EVENT_NAME || 'workflow_dispatch';
        const { changed, data } = await createPublication({
            db: getFirestore(app), ids, url, source, previous, force: event === 'workflow_dispatch' || event === 'repository_dispatch'
        });
        await fs.writeFile(path.join('_site', 'on-luyen-data.json'), JSON.stringify(data));
        const publish = changed || event !== 'schedule';
        await fs.appendFile(process.env.GITHUB_OUTPUT, 'publish=' + publish + '\n');
        console.log(publish ? 'Chuẩn bị công bố ' + data.sets.length + ' bộ.' : 'Dữ liệu công khai chưa thay đổi.');
    } finally {
        await deleteApp(app);
    }
}

module.exports = { createPublication };
if (require.main === module) main().catch(error => {
    console.error(error.message);
    process.exitCode = 1;
});
