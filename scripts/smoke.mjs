// Smoke test: runs the built bot against a mock Fluxer instance and asserts
// the full chain: discovery -> gateway IDENTIFY -> reaction -> threshold -> post.
// Then the gateway edge cases: close-frame drop -> RESUME -> INVALID_SESSION ->
// fresh IDENTIFY (heartbeats must survive), and a black-holed connection (no
// frames, no close) that the silence watchdog must tear down and recover from.
import {createServer} from 'node:http';
import {spawn} from 'node:child_process';
import {WebSocketServer} from 'ws';

const PORT = 8931;
const BASE = `http://127.0.0.1:${PORT}`;

let failures = 0;
const check = (name, condition, extra) => {
	if (condition) {
		console.log(`  ok: ${name}`);
	} else {
		failures++;
		console.error(`  FAIL: ${name}`, extra ?? '');
	}
};

const state = {
	postedBodies: [],
	messageFetches: 0,
	botMessageFetches: 0,
	customEmojiFetches: 0,
};

const server = createServer((req, res) => {
	const send = (status, body) => {
		res.writeHead(status, {'Content-Type': 'application/json'});
		res.end(JSON.stringify(body));
	};

	if (req.url === '/.well-known/fluxer') {
		return send(200, {
			endpoints: {
				api_public: BASE,
				gateway: `ws://127.0.0.1:${PORT}/gateway`,
				media: `${BASE}/media`,
				static_cdn: BASE,
			},
		});
	}

	const auth = req.headers.authorization ?? '';
	if (!auth.startsWith('Bot ')) {
		return send(401, {code: 'INVALID_AUTH_TOKEN', message: 'no bot prefix'});
	}

	if (req.method === 'GET' && /^\/v1\/guilds\/100\/channels$/.test(req.url)) {
		return send(200, [
			{id: '200', type: 0, guild_id: '100', name: 'Starboard'},
			{id: '300', type: 0, guild_id: '100', name: 'general'},
		]);
	}

	// Reactions as the HTTP API sends them today: the emoji `id` is always
	// present and null for a Unicode emoji (the gateway omits the key
	// instead), and so is `me`.
	if (req.method === 'GET' && req.url === '/v1/channels/300/messages/555') {
		state.messageFetches++;
		return send(200, {
			id: '555',
			channel_id: '300',
			author: {id: '42', username: 'aria', discriminator: '0042', global_name: 'Aria', avatar: 'abc123'},
			type: 0,
			content: 'you guys will not believe what the gateway said',
			timestamp: '2026-09-24T10:00:00.000Z',
			reactions: [{emoji: {id: null, name: '⭐'}, count: 2, me: false}],
			attachments: [
				{id: 'a1', filename: 'meme.png', content_type: 'image/png', size: 1, url: `${BASE}/media/meme.png`},
				{id: 'a2', filename: 'notes.txt', content_type: 'text/plain', size: 2, url: `${BASE}/media/notes.txt`},
			],
		});
	}

	if (req.method === 'GET' && req.url === '/v1/channels/300/messages/888') {
		// below-threshold message (1 star, threshold is 2)
		return send(200, {
			id: '888',
			channel_id: '300',
			author: {id: '42', username: 'aria', discriminator: '0042'},
			type: 0,
			content: 'not funny yet',
			timestamp: '2026-09-24T10:05:00.000Z',
			reactions: [{emoji: {id: null, name: '⭐'}, count: 1, me: false}],
			attachments: [],
		});
	}

	if (req.method === 'GET' && req.url === '/v1/channels/300/messages/444') {
		// A custom emoji that merely looks like the star (same name, real id)
		// with a high count, next to one real Unicode star (threshold is 2):
		// the look-alike must not count towards the threshold.
		state.customEmojiFetches++;
		return send(200, {
			id: '444',
			channel_id: '300',
			author: {id: '42', username: 'aria', discriminator: '0042'},
			type: 0,
			content: 'custom emoji bait',
			timestamp: '2026-09-24T10:10:00.000Z',
			reactions: [
				{emoji: {id: '7770001', name: '⭐'}, count: 5, me: false},
				{emoji: {id: null, name: '⭐'}, count: 1, me: false},
			],
			attachments: [],
		});
	}

	if (req.method === 'POST' && req.url === '/v1/channels/200/messages') {
		let raw = '';
		req.on('data', (chunk) => (raw += chunk));
		req.on('end', () => {
			state.postedBodies.push(JSON.parse(raw));
			send(200, {id: `post${state.postedBodies.length}`, channel_id: '200', content: ''});
		});
		return;
	}

	send(404, {code: 'UNKNOWN_ROUTE', message: req.url});
});

const wss = new WebSocketServer({server, path: '/gateway'});
let identifyPayload = null;
let resumePayloads = [];
let connections = 0;
let resumesSeen = 0;
// Connection on which the post-invalid-session IDENTIFY arrived, and whether
// that connection kept receiving heartbeats afterwards (the 0.1.1 wedge: the
// heartbeat timer used to die with the invalid session and never come back).
let freshIdentifyConn = 0;
let heartbeatAfterFreshIdentify = false;
// Connection the server went silent on (black hole: no frames, no close).
let blackHoleConn = 0;
// Connection on which RESUMED was sent, and whether heartbeats resumed there.
let resumedConn = 0;
let heartbeatAfterResume = false;

wss.on('connection', (ws) => {
	connections++;
	const conn = connections;
	ws.send(JSON.stringify({op: 10, d: {heartbeat_interval: 2000}}));

	ws.on('message', (raw) => {
		if (conn === blackHoleConn) return; // dead gateway swallows everything
		const payload = JSON.parse(raw.toString());
		if (payload.op === 2) {
			identifyPayload = payload.d;
			if (resumesSeen === 1 && freshIdentifyConn === 0) {
				// IDENTIFY after INVALID_SESSION on the same connection.
				freshIdentifyConn = conn;
				ws.send(JSON.stringify({op: 0, t: 'READY', s: 20, d: {
					session_id: 'sess-2',
					user: {id: '9999', username: 'starboarder', discriminator: '0001', flags: 0},
					guilds: [{id: '100', unavailable: true}],
				}}));
				ws.send(JSON.stringify({op: 0, t: 'GUILD_CREATE', s: 21, d: {
					id: '100',
					channels: [
						{id: '200', type: 0, guild_id: '100', name: 'Starboard'},
						{id: '300', type: 0, guild_id: '100', name: 'general'},
					],
				}}));
				return;
			}
			ws.send(JSON.stringify({op: 0, t: 'READY', s: 1, d: {
				session_id: 'sess-1',
				user: {id: '9999', username: 'starboarder', discriminator: '0001', flags: 0},
				guilds: [{id: '100', unavailable: true}],
			}}));
			ws.send(JSON.stringify({op: 0, t: 'GUILD_CREATE', s: 2, d: {
				id: '100',
				channels: [
					{id: '200', type: 0, guild_id: '100', name: 'Starboard'},
					{id: '300', type: 0, guild_id: '100', name: 'general'},
				],
			}}));

			setTimeout(() => {
				// Below threshold (1 star).
				ws.send(JSON.stringify({op: 0, t: 'MESSAGE_REACTION_ADD', s: 3, d: {
					user_id: '7', channel_id: '300', message_id: '888', emoji: {name: '⭐'}, guild_id: '100',
				}}));
				// Crosses threshold (2 stars).
				ws.send(JSON.stringify({op: 0, t: 'MESSAGE_REACTION_ADD', s: 4, d: {
					user_id: '7', channel_id: '300', message_id: '555', emoji: {name: '⭐'}, guild_id: '100',
				}}));
				ws.send(JSON.stringify({op: 0, t: 'MESSAGE_REACTION_ADD', s: 5, d: {
					user_id: '8', channel_id: '300', message_id: '555', emoji: {name: '⭐'}, guild_id: '100',
				}}));
				// Bot's own reaction: must be ignored.
				ws.send(JSON.stringify({op: 0, t: 'MESSAGE_REACTION_ADD', s: 6, d: {
					user_id: '9999', channel_id: '300', message_id: '777', emoji: {name: '⭐'}, guild_id: '100',
				}}));
				// Wrong emoji: must be ignored.
				ws.send(JSON.stringify({op: 0, t: 'MESSAGE_REACTION_ADD', s: 7, d: {
					user_id: '7', channel_id: '300', message_id: '666', emoji: {name: '🔥'}, guild_id: '100',
				}}));
				// Star inside the starboard channel itself: must be ignored.
				ws.send(JSON.stringify({op: 0, t: 'MESSAGE_REACTION_ADD', s: 8, d: {
					user_id: '7', channel_id: '200', message_id: '556', emoji: {name: '⭐'}, guild_id: '100',
				}}));
				// One real star next to a look-alike custom emoji: fetched, but
				// below threshold (1/2), so not posted.
				ws.send(JSON.stringify({op: 0, t: 'MESSAGE_REACTION_ADD', s: 9, d: {
					user_id: '7', channel_id: '300', message_id: '444', emoji: {name: '⭐'}, guild_id: '100',
				}}));
			}, 300);
		}
		if (payload.op === 1) ws.send(JSON.stringify({op: 11}));
		if (payload.op === 6) {
			resumePayloads.push(payload.d);
			resumesSeen++;
			if (resumesSeen === 1) {
				// First resume attempt: the session is gone (fresh connection
				// after a restart), so the gateway invalidates it.
				ws.send(JSON.stringify({op: 9, d: false}));
			} else {
				resumedConn = conn;
				heartbeatAfterResume = false;
				ws.send(JSON.stringify({op: 0, t: 'RESUMED', s: 30}));
			}
		}
		if (payload.op === 1 && conn === freshIdentifyConn) heartbeatAfterFreshIdentify = true;
		if (payload.op === 1 && conn === resumedConn && resumedConn !== 0) heartbeatAfterResume = true;
	});
});

let botLog = '';

server.listen(PORT, '127.0.0.1', () => {
	console.log(`mock instance on ${BASE}`);
	const child = spawn('node', ['dist/index.js'], {
		cwd: new URL('..', import.meta.url).pathname,
		env: {
			...process.env,
			INSTANCE_URL: BASE,
			BOT_TOKEN: '1234567890.secretsecret',
			STARBOARD_CHANNEL_NAME: 'starboard', // case-insensitive vs 'Starboard'
			STAR_EMOJI: '⭐',
			THRESHOLD: '2',
			DATA_DIR: '/tmp/starboarder-smoke-data',
			LOG_LEVEL: 'debug',
			// Shrink the silence watchdog (2 * 2000ms + 500ms) so the black-hole
			// phase runs fast; production keeps the 10s default.
			GATEWAY_WATCHDOG_MARGIN_MS: '500',
		},
		stdio: ['ignore', 'pipe', 'pipe'],
	});
	child.stdout.on('data', (d) => {
		botLog += d;
		process.stdout.write(`[bot] ${d}`);
	});
	child.stderr.on('data', (d) => {
		botLog += d; // warn/error levels log to stderr
		process.stderr.write(`[bot] ${d}`);
	});

	setTimeout(async () => {
		console.log('\n--- assertions ---');
		check('identified with raw token + properties + ignored_events',
			identifyPayload?.token === '1234567890.secretsecret' &&
			identifyPayload?.properties?.browser === 'starboarder' &&
			Array.isArray(identifyPayload?.ignored_events) &&
			identifyPayload.ignored_events.includes('TYPING_START') &&
			!identifyPayload.ignored_events.includes('MESSAGE_REACTION_ADD'),
			identifyPayload);

		check('exactly one starboard post', state.postedBodies.length === 1, state.postedBodies.length);
		const post = state.postedBodies[0];
		if (post) {
			check('content line + jump link',
				post.content === '⭐ 2 | #general\n[Jump to message](' + BASE + '/channels/100/300/555)',
				post.content);
			const embed = post.embeds?.[0];
			check('embed author name from global_name', embed?.author?.name === 'Aria', embed?.author);
			check('embed avatar uses discovered media endpoint',
				embed?.author?.icon_url === `${BASE}/media/avatars/42/abc123.webp`, embed?.author);
			check('embed description has content + non-image attachment link',
				embed?.description === 'you guys will not believe what the gateway said\n- [notes.txt](' + BASE + '/media/notes.txt)',
				embed?.description);
			check('embed image is the image attachment',
				embed?.image?.url === `${BASE}/media/meme.png`, embed?.image);
			check('embed url + timestamp + footer',
				embed?.url === `${BASE}/channels/100/300/555` &&
				embed?.timestamp === '2026-09-24T10:00:00.000Z' &&
				embed?.footer?.text === 'Message ID 555', embed);
			check('mentions suppressed', JSON.stringify(post.allowed_mentions) === '{"parse":[]}', post.allowed_mentions);
		}
		check('message below threshold not fetched/posted', state.messageFetches === 1, state.messageFetches);
	check('custom look-alike emoji does not count towards the threshold',
		state.customEmojiFetches === 1 && /Message 444 has 1\/2 stars; not yet/.test(botLog),
		botLog.split('\n').filter((l) => l.includes('444')).join(' | '));

		// -- Phase 2: drop -> resume -> INVALID_SESSION -> fresh IDENTIFY -------
		console.log('\n--- invalid-session test: dropping connection ---');
		for (const client of wss.clients) client.close(4000, 'Session drain requested; reconnect to continue');
		await new Promise((r) => setTimeout(r, 6500));

		const firstResume = resumePayloads[0];
		check('reconnected once after the drop', connections === 2, connections);
		check('sent RESUME with the retained session and last sequence',
			firstResume?.token === '1234567890.secretsecret' &&
			firstResume?.session_id === 'sess-1' &&
			typeof firstResume?.seq === 'number' && firstResume.seq >= 8,
			firstResume);
		check('identified fresh on the same connection after INVALID_SESSION',
			freshIdentifyConn === 2, freshIdentifyConn);
		check('heartbeats continue after the fresh identify',
			heartbeatAfterFreshIdentify, heartbeatAfterFreshIdentify);

		// -- Phase 3: black hole (no frames, no close) -> watchdog recovery ----
		console.log('\n--- watchdog test: gateway goes silent without closing ---');
		blackHoleConn = 2; // the server stops answering (and talking) entirely
		await new Promise((r) => setTimeout(r, 13000));

		const secondResume = resumePayloads[1];
		check('watchdog reconnected after the silent black hole', connections === 3, connections);
		check('watchdog kill was logged', /connection presumed dead/.test(botLog),
			botLog.split('\n').filter((l) => l.includes('WARN')).join(' | '));
		check('second resume used the fresh session',
			secondResume?.session_id === 'sess-2' &&
			typeof secondResume?.seq === 'number' && secondResume.seq >= 21,
			secondResume);
		check('heartbeats continue after the watchdog reconnect', heartbeatAfterResume);

		const {readFile} = await import('node:fs/promises');
		const store = JSON.parse(await readFile('/tmp/starboarder-smoke-data/starred.json', 'utf8'));
		check('store recorded the starboard mapping',
			store.starred?.['555']?.starboardMessageId === 'post1' && store.starred?.['555']?.guildId === '100',
			JSON.stringify(store));

		child.kill('SIGTERM');
		await new Promise((r) => setTimeout(r, 500));
		wss.close();
		server.close();
		console.log(failures === 0 ? '\nALL PASSED' : `\n${failures} FAILURES`);
		process.exit(failures === 0 ? 0 : 1);
	}, 3500);
});
