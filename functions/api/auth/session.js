import { renewSession, deleteSession, deleteAllSessions, getUserIdFromSession, sessionCookie } from '../_lib/sessions.js';

const NO_STORE = { 'Cache-Control': 'no-store' };

// Called on every page load: says who is signed in and keeps the session (and its cookie) alive.
export async function onRequestGet(context) {
    const { userId, cookie } = await renewSession(context);
    if (!userId) return Response.json({ userId: null }, { headers: NO_STORE });
    const user = await context.env.db.prepare('SELECT name, email FROM users WHERE user_id = ?').bind(userId).first();
    if (!user) return Response.json({ userId: null }, { headers: NO_STORE });
    return Response.json({ userId, name: user.name || '', email: user.email }, {
        headers: { 'Set-Cookie': cookie, ...NO_STORE },
    });
}

export async function onRequestDelete(context) {
    const all = new URL(context.request.url).searchParams.get('all') === '1';
    if (all) {
        const userId = await getUserIdFromSession(context);
        if (userId) await deleteAllSessions(context, userId);
        else await deleteSession(context);
    } else {
        await deleteSession(context);
    }
    return Response.json({ userId: null }, { headers: { 'Set-Cookie': sessionCookie('', 0), ...NO_STORE } });
}
