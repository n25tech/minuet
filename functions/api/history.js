import { getUserIdFromSession } from './_lib/sessions.js';
import { ToolError, listHistory, undo, clearHistory } from './_lib/workspace.js';

// The record of changes made through access tokens, for the signed-in user to review and undo in the app.
export async function onRequestGet(context) {
    const userId = await getUserIdFromSession(context);
    if (!userId) return Response.json({ error: 'Not signed in' }, { status: 401 });
    return Response.json({ changes: await listHistory(context.env.db, userId, 50) });
}

// POST { undo: "<history id>" }
export async function onRequestPost(context) {
    const userId = await getUserIdFromSession(context);
    if (!userId) return Response.json({ error: 'Not signed in' }, { status: 401 });
    if (!(context.request.headers.get('Content-Type') || '').toLowerCase().startsWith('application/json')) {
        return Response.json({ error: 'Content-Type must be application/json' }, { status: 415 });
    }
    let body = null;
    try { body = await context.request.json(); } catch { /* handled below */ }
    if (!body || typeof body.undo !== 'string') return Response.json({ error: 'Nothing to undo' }, { status: 400 });
    try {
        await undo(context.env.db, userId, 'You', body.undo);
        return Response.json({ undone: body.undo });
    } catch (error) {
        if (error instanceof ToolError) return Response.json({ error: error.message }, { status: 409 });
        throw error;
    }
}

// DELETE /api/history[?olderThanDays=7 | ?id=<history id>] - clears log entries without modifying notes or calendar.
export async function onRequestDelete(context) {
    const userId = await getUserIdFromSession(context);
    if (!userId) return Response.json({ error: 'Not signed in' }, { status: 401 });
    const params = new URL(context.request.url).searchParams;
    const id = params.get('id');
    const rawDays = params.get('olderThanDays');
    if (id !== null && rawDays !== null) {
        return Response.json({ error: 'Pass either id or olderThanDays, not both' }, { status: 400 });
    }
    let olderThanDays = null;
    if (rawDays !== null) {
        olderThanDays = Number(rawDays);
        if (!Number.isFinite(olderThanDays) || olderThanDays <= 0 || olderThanDays > 3650) {
            return Response.json({ error: 'olderThanDays must be a positive number of days' }, { status: 400 });
        }
    }
    const { deleted } = await clearHistory(context.env.db, userId, { id: id || null, olderThanDays });
    return Response.json({ cleared: true, deleted });
}
