(function (global) {
    'use strict';

    const operators = {
        '==': 'EQUAL', '>': 'GREATER_THAN', '>=': 'GREATER_THAN_OR_EQUAL',
        '<': 'LESS_THAN', '<=': 'LESS_THAN_OR_EQUAL', in: 'IN'
    };

    function encode(value) {
        if (value instanceof Date) return { timestampValue: value.toISOString() };
        if (Array.isArray(value)) return { arrayValue: { values: value.map(encode) } };
        if (typeof value === 'string') return { stringValue: value };
        if (typeof value === 'boolean') return { booleanValue: value };
        if (Number.isSafeInteger(value)) return { integerValue: String(value) };
        throw new TypeError('Giá trị lọc Firestore không hợp lệ.');
    }

    function decode(value) {
        if ('timestampValue' in value) return new Date(value.timestampValue);
        if ('integerValue' in value) return Number(value.integerValue);
        if ('doubleValue' in value) return Number(value.doubleValue);
        if ('mapValue' in value) return decodeFields(value.mapValue.fields);
        if ('arrayValue' in value) return (value.arrayValue.values || []).map(decode);
        return value.stringValue ?? value.booleanValue ?? value.referenceValue ?? null;
    }

    function decodeFields(fields = {}) {
        return Object.fromEntries(Object.entries(fields).map(([key, value]) => [key, decode(value)]));
    }

    function buildQuery(collectionId, options) {
        const query = { from: [{ collectionId }] };
        const fieldFilter = ([fieldPath, op, value]) => ({
            fieldFilter: { field: { fieldPath }, op: operators[op], value: encode(value) }
        });
        const filters = (options.filters || []).map(fieldFilter);
        const alternatives = (options.any || []).map(fieldFilter);
        if (alternatives.length === 1) filters.push(alternatives[0]);
        if (alternatives.length > 1) filters.push({ compositeFilter: { op: 'OR', filters: alternatives } });
        if (filters.length === 1) query.where = filters[0];
        if (filters.length > 1) query.where = { compositeFilter: { op: 'AND', filters } };
        if (options.fields) query.select = { fields: options.fields.map(fieldPath => ({ fieldPath })) };
        if (options.order) query.orderBy = options.order.map(([fieldPath, direction]) => ({ field: { fieldPath }, direction }));
        if (options.after) query.startAt = { before: false, values: options.after };
        if (options.limit) query.limit = options.limit;
        return query;
    }

    async function request(auth, method, body, signal) {
        const user = auth.currentUser;
        const projectId = auth.app.options.projectId;
        if (!user || !projectId) throw new Error('Phiên đăng nhập Firestore đã hết hạn.');
        const token = await user.getIdToken();
        if (auth.currentUser !== user) throw new Error('Phiên đăng nhập đã thay đổi.');
        const endpoint = 'https://firestore.googleapis.com/v1/projects/' + encodeURIComponent(projectId) + '/databases/(default)/documents';
        const response = await fetch(endpoint + ':' + method, {
            method: 'POST', signal: signal || AbortSignal.timeout(20000),
            headers: { Authorization: 'Bearer ' + token, 'Content-Type': 'application/json' },
            body: JSON.stringify(body)
        });
        const result = await response.json();
        const failure = result.error || (Array.isArray(result) && result.find(item => item.error)?.error);
        if (!response.ok || failure) {
            const error = new Error(failure?.message || 'Lỗi yêu cầu Firestore (HTTP ' + response.status + ').');
            error.code = String(failure?.status || response.status).toLowerCase().replaceAll('_', '-');
            throw error;
        }
        if (!Array.isArray(result)) throw new Error('Firestore trả về dữ liệu không hợp lệ.');
        return result;
    }

    async function countSnapshot(auth, collectionId, options = {}) {
        const body = { structuredAggregationQuery: {
            structuredQuery: buildQuery(collectionId, options), aggregations: [{ alias: 'total', count: {} }]
        } };
        if (options.readTime) body.readTime = options.readTime;
        const result = await request(auth, 'runAggregationQuery', body, options.signal);
        const snapshot = result.find(item => item.result);
        const value = Number(snapshot?.result.aggregateFields.total.integerValue);
        if (!Number.isSafeInteger(value)) throw new Error('Firestore chưa trả về số đếm.');
        return { value, readTime: snapshot.readTime };
    }

    async function count(auth, collectionId, options = {}) {
        return (await countSnapshot(auth, collectionId, options)).value;
    }

    async function list(auth, collectionId, options = {}) {
        const result = await request(auth, 'runQuery', { structuredQuery: buildQuery(collectionId, options) }, options.signal);
        const documents = result.flatMap(item => item.document ? [item.document] : []);
        let after;
        if (options.order && documents.length) {
            const tail = documents.at(-1);
            after = options.order.map(([field]) => field === '__name__' ? { referenceValue: tail.name } : tail.fields[field]);
        }
        return { after, records: documents.map(doc => ({ ...decodeFields(doc.fields), id: doc.name.split('/').at(-1) })) };
    }

    global.LuatgtFirestoreRead = { count, countSnapshot, list };
})(globalThis);
