import { basename, extname } from "node:path";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";

type Theme = ExtensionContext["ui"]["theme"];
type SessionRole = "main" | "worker";
type SessionPhase = "waiting" | "streaming" | "tool" | "complete";

interface SessionThroughput {
	readonly sessionId: string;
	readonly role: SessionRole;
	readonly order: number;
	label: string;
	model: string;
	thinkingLevel: string;
	phase: SessionPhase;
	toolName?: string;
	messageStartedAt: number;
	requestStartedAt: number;
	firstTokenAt: number;
	ttftMs: number | null;
	messageChars: number;
	messageTokens: number;
	totalTokens: number;
	tps: number;
	updatedAt: number;
	completedAt?: number;
	messageOpen: boolean;
}

interface ThroughputRegistry {
	readonly version: 1;
	nextOrder: number;
	mainSessionId?: string;
	readonly sessions: Map<string, SessionThroughput>;
}

const REGISTRY_KEY = Symbol.for("omp.throughput.registry.v1");
const UI_INTERVAL_MS = 200;
const COMPLETED_RETENTION_MS = 3_000;
const STALE_SESSION_MS = 10 * 60_000;
const SPARK_LENGTH = 12;
const MAX_WORKER_ROWS = 8;
const FAST_TPS = 50;
const MEDIUM_TPS = 20;
const GAUGE_FLOOR = 40;
const WORKER_GAUGE_WIDTH = 9;
const AGENT_BADGE_WIDTH = 8;
const TRACK = "·";
const BLOCKS = ["▁", "▂", "▃", "▄", "▅", "▆", "▇", "█"];
const PARTIAL_BLOCKS = [" ", "▏", "▎", "▍", "▌", "▋", "▊", "▉"];
const SPINNER = ["⠋", "⠙", "⠹", "⠸", "⠼", "⠴", "⠦", "⠧", "⠇", "⠏"];

function isThroughputRegistry(value: unknown): value is ThroughputRegistry {
	return (
		value !== null &&
		typeof value === "object" &&
		"version" in value &&
		value.version === 1 &&
		"nextOrder" in value &&
		typeof value.nextOrder === "number" &&
		"sessions" in value &&
		value.sessions instanceof Map
	);
}

function getRegistry(): ThroughputRegistry {
	const existing = Reflect.get(globalThis, REGISTRY_KEY);
	if (isThroughputRegistry(existing)) return existing;

	const created: ThroughputRegistry = {
		version: 1,
		nextOrder: 0,
		sessions: new Map(),
	};
	Reflect.set(globalThis, REGISTRY_KEY, created);
	return created;
}

function estimateTokens(chars: number): number {
	return Math.ceil(chars / 4);
}

function speedColor(theme: Theme, tps: number, text: string): string {
	if (tps >= FAST_TPS) return theme.fg("success", text);
	if (tps >= MEDIUM_TPS) return theme.fg("warning", text);
	return theme.fg("error", text);
}

function formatDuration(ms: number): string {
	if (ms < 0) return "—";
	if (ms < 1_000) return `${Math.round(ms)}ms`;
	return `${(ms / 1_000).toFixed(2)}s`;
}

function formatRate(tps: number): string {
	if (tps < 10) return tps.toFixed(1);
	if (tps < 100) return tps.toFixed(0);
	return Math.round(tps).toString();
}

function formatTokens(tokens: number): string {
	if (tokens >= 1_000_000) return `${(tokens / 1_000_000).toFixed(1)}m`;
	if (tokens >= 1_000) return `${(tokens / 1_000).toFixed(1)}k`;
	return Math.round(tokens).toString();
}

function truncate(value: string, width: number): string {
	if (value.length <= width) return value;
	if (width <= 1) return value.slice(0, width);
	return `${value.slice(0, width - 1)}…`;
}

function pad(value: string, width: number): string {
	return truncate(value, width).padEnd(width);
}

function renderGauge(theme: Theme, tps: number, scale: number, width: number): string {
	const fraction = scale > 0 ? Math.min(1, Math.max(0, tps / scale)) : 0;
	const eighths = Math.round(fraction * width * 8);
	const full = Math.floor(eighths / 8);
	const remainder = eighths % 8;
	let fill = "█".repeat(full);
	let used = full;

	if (full < width && remainder > 0) {
		fill += PARTIAL_BLOCKS[remainder];
		used++;
	}

	return (
		theme.fg("dim", "▕") +
		speedColor(theme, tps, fill) +
		theme.fg("dim", `${TRACK.repeat(width - used)}▏`)
	);
}

function renderSparkline(theme: Theme, history: readonly number[]): string {
	const values = history.slice(-SPARK_LENGTH);
	if (values.length === 0) return theme.fg("dim", TRACK.repeat(SPARK_LENGTH));

	let minimum = Infinity;
	let maximum = 0;
	for (const value of values) {
		minimum = Math.min(minimum, value);
		maximum = Math.max(maximum, value);
	}
	const range = maximum - minimum;
	let result = theme.fg("dim", TRACK.repeat(SPARK_LENGTH - values.length));

	for (const value of values) {
		const level =
			range < 1e-6
				? maximum > 0
					? 4
					: 0
				: Math.min(7, Math.max(0, Math.round(((value - minimum) / range) * 7)));
		result += speedColor(theme, value, BLOCKS[level]);
	}
	return result;
}

const P2_BOOTSTRAP = 64;

class P2Quantile {
	private readonly p: number;
	private readonly dn: number[] = [0, 0, 0, 0, 0];
	private q: number[] = [];
	private n: number[] = [];
	private np: number[] = [];
	private count = 0;
	private buf: number[] = [];

	constructor(p: number) {
		this.p = p;
		this.dn[1] = p / 2;
		this.dn[2] = p;
		this.dn[3] = (1 + p) / 2;
		this.dn[4] = 1;
	}

	reset(): void {
		this.q = [];
		this.n = [];
		this.np = [];
		this.count = 0;
		this.buf = [];
	}

	private static quantInSorted(s: number[], f: number): number {
		return s[Math.min(s.length - 1, Math.max(0, Math.ceil(s.length * f) - 1))];
	}

	add(x: number): void {
		if (this.count < P2_BOOTSTRAP) {
			this.buf.push(x);
			this.count++;
			return;
		}
		if (this.count === P2_BOOTSTRAP) {
			const s = [...this.buf].sort((left, right) => left - right);
			const rank = (f: number): number => Math.min(P2_BOOTSTRAP, Math.max(1, Math.ceil(P2_BOOTSTRAP * f)));
			this.q = [
				s[0],
				P2Quantile.quantInSorted(s, this.p / 2),
				P2Quantile.quantInSorted(s, this.p),
				P2Quantile.quantInSorted(s, (1 + this.p) / 2),
				s[P2_BOOTSTRAP - 1],
			];
			this.n = [1, rank(this.p / 2), rank(this.p), rank((1 + this.p) / 2), P2_BOOTSTRAP];
			this.np = [
				1,
				1 + this.dn[1] * (P2_BOOTSTRAP - 1),
				1 + this.dn[2] * (P2_BOOTSTRAP - 1),
				1 + this.dn[3] * (P2_BOOTSTRAP - 1),
				P2_BOOTSTRAP,
			];
		}
		this.count++;
		let k: number;
		if (x < this.q[0]) {
			this.q[0] = x;
			k = 0;
		} else if (x > this.q[4]) {
			this.q[4] = x;
			k = 3;
		} else {
			k = 1;
			while (k < 4 && x > this.q[k]) k++;
			k--;
		}
		for (let i = k + 1; i < 5; i++) this.n[i]++;
		for (let i = 0; i < 5; i++) this.np[i] += this.dn[i];
		for (let i = 1; i <= 3; i++) {
			const d = this.np[i] - this.n[i];
			if ((d >= 1 && this.n[i + 1] - this.n[i] > 1) || (d <= -1 && this.n[i - 1] - this.n[i] < -1)) {
				const sign = d >= 0 ? 1 : -1;
				const parab =
					this.q[i] +
					(sign / (this.n[i + 1] - this.n[i - 1])) *
						((this.np[i] - this.n[i - 1]) * ((this.q[i + 1] - this.q[i]) / (this.n[i + 1] - this.n[i])) +
							(this.n[i + 1] - this.np[i]) * ((this.q[i] - this.q[i - 1]) / (this.n[i] - this.n[i - 1])));
				if (this.q[i - 1] < parab && parab < this.q[i + 1]) this.q[i] = parab;
				else this.q[i] = this.q[i] + sign * ((this.q[i + sign] - this.q[i]) / (this.n[i + sign] - this.n[i]));
				this.n[i] += sign;
			}
		}
	}

	quantile(): number {
		if (this.count === 0) return 0;
		if (this.count <= P2_BOOTSTRAP) {
			const s = [...this.buf].sort((left, right) => left - right);
			return P2Quantile.quantInSorted(s, this.p);
		}
		return this.q[2];
	}
}

function sessionLabel(ctx: ExtensionContext): string {
	const explicitName = ctx.sessionManager.getSessionName();
	if (explicitName) return explicitName;

	const sessionFile = ctx.sessionManager.getSessionFile();
	if (sessionFile) {
		const extension = extname(sessionFile);
		return basename(sessionFile, extension);
	}
	return ctx.sessionManager.getSessionId().slice(0, 8);
}

function modelLabel(ctx: ExtensionContext): string {
	const model = ctx.model;
	return model ? `${model.provider}/${model.id}` : "unknown-model";
}

function outputTokens(message: unknown): number | undefined {
	if (message === null || typeof message !== "object" || !("usage" in message)) return undefined;
	const usage = message.usage;
	if (usage === null || typeof usage !== "object" || !("output" in usage)) return undefined;
	return typeof usage.output === "number" && usage.output > 0 ? usage.output : undefined;
}

function currentRate(session: SessionThroughput, timestamp: number): number {
	if (session.phase !== "streaming" || session.firstTokenAt === 0) return session.tps;
	const elapsedSeconds = (timestamp - session.firstTokenAt) / 1_000;
	return elapsedSeconds >= 0.1 ? session.messageTokens / elapsedSeconds : 0;
}
const AGENT_BADGE_TRUNCATIONS: Record<string, string> = {
	designer: "design",
	reviewer: "review",
	librarian: "libr",
};

function agentBadgeColor(theme: Theme, agent: string, text: string): string {
	switch (agent) {
		case "scout":
			return theme.fg("accent", text);
		case "designer":
			return theme.fg("warning", text);
		case "reviewer":
			return theme.fg("success", text);
		case "librarian":
		case "sonic":
			return theme.fg("accent", text);
		default:
			return theme.fg("dim", text);
	}
}

function renderAgentBadge(theme: Theme, agent: string | undefined): string {
	if (!agent) return " ".repeat(AGENT_BADGE_WIDTH);
	const label = AGENT_BADGE_TRUNCATIONS[agent] ?? truncate(agent, AGENT_BADGE_WIDTH);
	return agentBadgeColor(theme, agent, pad(label, AGENT_BADGE_WIDTH));
}

export default function throughput(pi: ExtensionAPI): void {
	const registry = getRegistry();
	let state: SessionThroughput | undefined;
	let uiTimer: ReturnType<typeof setInterval> | undefined;
	let uiTick = 0;
	const mainSpark: number[] = [];
	let mainCount = 0;
	let mainSum = 0;
	const mainP95 = new P2Quantile(0.95);
	const nameToAgent = new Map<string, string>();
	let mainStats = { last: 0, mean: 0, p95: 0 };
	let cachedCols = -1;
	let cachedLabelWidth = 0;
	let cachedModelWidth = 0;

	function recordMainTps(tps: number): void {
		mainSpark.push(tps);
		if (mainSpark.length > SPARK_LENGTH) mainSpark.shift();
		mainCount++;
		mainSum += tps;
		mainP95.add(tps);
		mainStats.last = tps;
		mainStats.mean = mainCount > 0 ? mainSum / mainCount : 0;
		mainStats.p95 = mainP95.quantile();
	}

	function ttftLabel(theme: Theme, s: SessionThroughput): string {
		return theme.fg("dim", `⏱ ${s.ttftMs == null ? "—" : formatDuration(s.ttftMs)}`);
	}

	function removeCurrentState(): void {
		if (!state) return;
		registry.sessions.delete(state.sessionId);
		state = undefined;
	}

	function ensureState(ctx: ExtensionContext): SessionThroughput {
		const sessionId = ctx.sessionManager.getSessionId();
		if (state?.sessionId === sessionId) {
			state.label = sessionLabel(ctx);
			state.model = modelLabel(ctx);
			state.thinkingLevel = String(pi.getThinkingLevel());
			registry.sessions.set(sessionId, state);
			return state;
		}

		removeCurrentState();
		if (registry.mainSessionId === undefined) registry.mainSessionId = sessionId;
		const timestamp = Date.now();
		state = {
			sessionId,
			role: registry.mainSessionId === sessionId ? "main" : "worker",
			order: registry.nextOrder++,
			label: sessionLabel(ctx),
			model: modelLabel(ctx),
			thinkingLevel: String(pi.getThinkingLevel()),
			phase: "waiting",
			messageStartedAt: 0,
			requestStartedAt: 0,
			firstTokenAt: 0,
			ttftMs: null,
			messageChars: 0,
			messageTokens: 0,
			totalTokens: 0,
			tps: 0,
			updatedAt: timestamp,
			messageOpen: false,
		};
		registry.sessions.set(sessionId, state);
		return state;
	}

	function pruneWorkers(timestamp: number): void {
		for (const [sessionId, worker] of registry.sessions) {
			if (worker.role !== "worker") continue;
			const completedExpired =
				worker.phase === "complete" &&
				worker.completedAt !== undefined &&
				timestamp - worker.completedAt > COMPLETED_RETENTION_MS;
			const stale = timestamp - worker.updatedAt > STALE_SESSION_MS;
			if (completedExpired || stale) registry.sessions.delete(sessionId);
		}
	}

	function mainRow(
		theme: Theme,
		main: SessionThroughput,
		labelWidth: number,
		modelWidth: number,
		scale: number,
		timestamp: number,
	): string | undefined {
		const label = theme.fg("accent", pad("main", labelWidth));
		const badge = " ".repeat(AGENT_BADGE_WIDTH);
		const model = theme.fg("dim", pad(`${main.model}:${main.thinkingLevel}`, modelWidth));
		const dimSeparator = theme.fg("dim", "·");

		if (main.phase === "streaming") {
			const tps = currentRate(main, timestamp);
			const icon = theme.fg("accent", SPINNER[uiTick % SPINNER.length]);
			const gauge = renderGauge(theme, tps, scale, WORKER_GAUGE_WIDTH);
			const rate = speedColor(theme, tps, `⚡ ${formatRate(tps)} tps`);
			const tokens = formatTokens(main.messageTokens);
			return `${icon} ${label}  ${badge}  ${model}  ${gauge} ${rate} ${dimSeparator} ${ttftLabel(theme, main)} ${dimSeparator} ${theme.fg("dim", `${tokens} tok`)}`;
		}

		if (main.phase === "tool") {
			const tool = truncate(main.toolName ?? "tool", 18);
			const tokens = formatTokens(main.totalTokens);
			return `${theme.fg("warning", "◇")} ${label}  ${badge}  ${model}  ${theme.fg("warning", tool)} ${dimSeparator} ${theme.fg("dim", `last ⚡ ${formatRate(mainStats.last)} tps`)} ${dimSeparator} ${ttftLabel(theme, main)} ${dimSeparator} ${theme.fg("dim", `${tokens} tok`)}`;
		}

		return undefined;
	}

	function workerRow(
		theme: Theme,
		worker: SessionThroughput,
		labelWidth: number,
		modelWidth: number,
		scale: number,
		timestamp: number,
	): string {
		const label = pad(worker.label, labelWidth);
		const model = pad(`${worker.model}:${worker.thinkingLevel}`, modelWidth);
		const badge = renderAgentBadge(theme, nameToAgent.get(worker.label));
		const totalTokens = formatTokens(worker.totalTokens + (worker.messageOpen ? worker.messageTokens : 0));
		const dimSeparator = theme.fg("dim", "·");

		if (worker.phase === "streaming") {
			const tps = currentRate(worker, timestamp);
			const icon = theme.fg("accent", SPINNER[uiTick % SPINNER.length]);
			const gauge = renderGauge(theme, tps, scale, WORKER_GAUGE_WIDTH);
			const rate = speedColor(theme, tps, `⚡ ${formatRate(tps)} tps`);
			return `${icon} ${theme.fg("accent", label)}  ${badge}  ${theme.fg("dim", model)}  ${gauge} ${rate} ${dimSeparator} ${ttftLabel(theme, worker)} ${dimSeparator} ${theme.fg("dim", `${totalTokens} tok`)}`;
		}

		if (worker.phase === "tool") {
			const tool = truncate(worker.toolName ?? "tool", 18);
			return `${theme.fg("warning", "◇")} ${label}  ${badge}  ${theme.fg("dim", model)}  ${theme.fg("warning", tool)} ${dimSeparator} ${theme.fg("dim", `last ⚡ ${formatRate(worker.tps)} tps`)} ${dimSeparator} ${ttftLabel(theme, worker)} ${dimSeparator} ${theme.fg("dim", `${totalTokens} tok`)}`;
		}

		if (worker.phase === "complete") {
			return `${theme.fg("success", "✓")} ${theme.fg("dim", label)}  ${badge}  ${theme.fg("dim", model)}  ${theme.fg("dim", `done ${dimSeparator} ⚡ ${formatRate(worker.tps)} tps`)} ${dimSeparator} ${ttftLabel(theme, worker)} ${dimSeparator} ${theme.fg("dim", `${totalTokens} tok`)}`;
		}

		return `${theme.fg("dim", "·")} ${label}  ${badge}  ${theme.fg("dim", model)}  ${theme.fg("dim", `waiting ${dimSeparator} last ⚡ ${formatRate(worker.tps)} tps`)} ${dimSeparator} ${ttftLabel(theme, worker)} ${dimSeparator} ${theme.fg("dim", `${totalTokens} tok`)}`;
	}

	function renderPanel(ctx: ExtensionContext): void {
		const timestamp = Date.now();
		pruneWorkers(timestamp);
		const main = ensureState(ctx);
		const workers = [...registry.sessions.values()]
			.filter((candidate) => candidate.role === "worker" && candidate.sessionId !== main.sessionId)
			.sort((left, right) => {
				if (left.phase === "complete" && right.phase !== "complete") return 1;
				if (right.phase === "complete" && left.phase !== "complete") return -1;
				return left.order - right.order;
			});
		if (workers.includes(main) || registry.sessions.size !== workers.length + 1) {
			console.error("[omp-tp-anomaly]", JSON.stringify({ mainSid: main.sessionId, mainRole: main.role, regSize: registry.sessions.size, workersLen: workers.length, entries: [...registry.sessions.values()].map((s) => ({ sid: s.sessionId, role: s.role, label: s.label, phase: s.phase, tps: s.tps.toFixed(1), tok: s.totalTokens + (s.messageOpen ? s.messageTokens : 0) })) }));
		}

		const mainActive = main.phase === "streaming" || main.phase === "tool";
		let activeCount = mainActive ? 1 : 0;
		let streamingCount = 0;
		let aggregateTps = 0;
		let aggregateTokens = main.totalTokens + (main.messageOpen ? main.messageTokens : 0);
		let scale = GAUGE_FLOOR;
		if (main.phase === "streaming") {
			streamingCount++;
			const tps = currentRate(main, timestamp);
			aggregateTps += tps;
			scale = Math.max(scale, tps);
		}
		for (const worker of workers) {
			aggregateTokens += worker.totalTokens + (worker.messageOpen ? worker.messageTokens : 0);
			if (worker.phase === "complete") continue;
			activeCount++;
			if (worker.phase === "streaming") {
				streamingCount++;
				const tps = currentRate(worker, timestamp);
				aggregateTps += tps;
				scale = Math.max(scale, tps);
			}
		}

		const theme = ctx.ui.theme;
		const cols = process.stdout.columns ?? 100;
		if (cols !== cachedCols) {
			cachedCols = cols;
			const terminalWidth = Math.max(60, cols);
			cachedLabelWidth = Math.min(24, Math.max(12, Math.floor((terminalWidth - 58) * 0.45)));
			cachedModelWidth = Math.min(24, Math.max(14, terminalWidth - cachedLabelWidth - 65));
		}
		const labelWidth = cachedLabelWidth;
		const modelWidth = cachedModelWidth;
		const headerParts: string[] = [theme.fg("accent", "Throughput")];
		if (mainCount > 0) {
			headerParts.push(
				renderSparkline(theme, mainSpark),
				`${speedColor(theme, mainStats.last, formatRate(mainStats.last))} ${theme.fg("dim", "tps")}`,
				theme.fg("dim", "·"),
				`${theme.fg("dim", "μ")} ${speedColor(theme, mainStats.mean, formatRate(mainStats.mean))}`,
				theme.fg("dim", "·"),
				`${theme.fg("dim", "p95")} ${speedColor(theme, mainStats.p95, formatRate(mainStats.p95))}`,
			);
		}
		headerParts.push(
			theme.fg("dim", "·"),
			`${activeCount} active`,
			theme.fg("dim", "·"),
			`${streamingCount} streaming`,
			theme.fg("dim", "·"),
			`${speedColor(theme, aggregateTps, formatRate(aggregateTps))} ${theme.fg("dim", "tps total")}`,
			theme.fg("dim", "·"),
			theme.fg("dim", `${formatTokens(aggregateTokens)} tok`),
		);
		const header = headerParts.join(" ");

		const shownWorkers = workers.slice(0, MAX_WORKER_ROWS);
		const mainLine = mainRow(theme, main, labelWidth, modelWidth, scale, timestamp);
		const lines = [
			header,
			...(mainLine ? [mainLine] : []),
			...shownWorkers.map((worker) => workerRow(theme, worker, labelWidth, modelWidth, scale, timestamp)),
		];
		if (workers.length > shownWorkers.length) {
			lines.push(theme.fg("dim", `  … ${workers.length - shownWorkers.length} more workers`));
		}
		// Text drops whitespace-only lines, so a themed space is the smallest invisible row.
		if (lines.length === 1) lines.push(theme.fg("dim", " "));
		ctx.ui.setWidget("throughput-workers", lines, { placement: "aboveEditor" });
	}

	function renderUi(ctx: ExtensionContext): void {
		uiTick++;
		renderPanel(ctx);
	}

	function startUi(ctx: ExtensionContext): void {
		const current = ensureState(ctx);
		if (current.role !== "main") return;
		clearInterval(uiTimer);
		uiTimer = setInterval(() => renderUi(ctx), UI_INTERVAL_MS);
		renderUi(ctx);
	}

	function stopUi(ctx: ExtensionContext): void {
		clearInterval(uiTimer);
		uiTimer = undefined;
		if (state?.role !== "main") return;
		ctx.ui.setWidget("throughput-workers", undefined, { placement: "aboveEditor" });
	}

	pi.on("session_start", (_event, ctx) => {
		const current = ensureState(ctx);
		if (current.role === "main") {
			mainSpark.length = 0;
			mainCount = 0;
			mainSum = 0;
			mainP95.reset();
			mainStats.last = 0;
			mainStats.mean = 0;
			mainStats.p95 = 0;
			startUi(ctx);
		}
	});

	pi.on("before_provider_request", (_event, ctx) => {
		const current = ensureState(ctx);
		current.requestStartedAt = Date.now();
		current.ttftMs = null;
		current.updatedAt = current.requestStartedAt;
	});

	pi.on("agent_start", (_event, ctx) => {
		const current = ensureState(ctx);
		current.phase = "waiting";
		current.completedAt = undefined;
		current.toolName = undefined;
		current.updatedAt = Date.now();
		if (current.role === "worker") {
			current.totalTokens = 0;
			current.tps = 0;
		}
	});

	pi.on("message_start", (event, ctx) => {
		if (event.message.role !== "assistant") return;
		const current = ensureState(ctx);
		const timestamp = Date.now();
		current.phase = "streaming";
		current.toolName = undefined;
		current.messageStartedAt = timestamp;
		if (current.requestStartedAt === 0) {
			current.requestStartedAt = timestamp;
			current.ttftMs = null;
		}
		current.firstTokenAt = 0;
		current.messageChars = 0;
		current.messageTokens = 0;
		current.tps = 0;
		current.updatedAt = timestamp;
		current.messageOpen = true;
	});

	pi.on("message_update", (event, ctx) => {
		if (event.message.role !== "assistant") return;
		const delta = event.assistantMessageEvent;
		if (delta.type !== "text_delta" && delta.type !== "thinking_delta" && delta.type !== "toolcall_delta") return;
		if (!delta.delta) return;

		const current = ensureState(ctx);
		const timestamp = Date.now();
		if (current.firstTokenAt === 0) {
			current.firstTokenAt = timestamp;
			if (current.requestStartedAt > 0) current.ttftMs = Math.max(0, timestamp - current.requestStartedAt);
		}
		current.messageChars += delta.delta.length;
		current.messageTokens = outputTokens(event.message) ?? estimateTokens(current.messageChars);
		const elapsedSeconds = (timestamp - current.firstTokenAt) / 1_000;
		current.tps = elapsedSeconds >= 0.1 ? current.messageTokens / elapsedSeconds : 0;
		current.updatedAt = timestamp;
	});

	pi.on("message_end", (event, ctx) => {
		if (event.message.role !== "assistant") return;
		const current = ensureState(ctx);
		if (!current.messageOpen) return;
		const timestamp = Date.now();
		const tokens = outputTokens(event.message) ?? estimateTokens(current.messageChars);
		const reference = current.firstTokenAt || current.messageStartedAt;
		const elapsedSeconds = (timestamp - reference) / 1_000;
		current.messageTokens = tokens;
		if (current.ttftMs == null && current.requestStartedAt > 0 && current.firstTokenAt > 0) {
			current.ttftMs = Math.max(0, current.firstTokenAt - current.requestStartedAt);
		}
		current.requestStartedAt = 0;
		current.tps = elapsedSeconds >= 0.1 && tokens > 0 ? tokens / elapsedSeconds : 0;
		current.totalTokens += tokens;
		current.messageOpen = false;
		current.phase = "waiting";
		current.updatedAt = timestamp;

		if (current.role === "main" && current.tps > 0) {
			recordMainTps(current.tps);
		}
	});

	pi.on("tool_execution_start", (event, ctx) => {
		const current = ensureState(ctx);
		current.phase = "tool";
		current.toolName = event.toolName;
		current.updatedAt = Date.now();
	});

	pi.on("tool_execution_end", (_event, ctx) => {
		const current = ensureState(ctx);
		current.phase = "waiting";
		current.toolName = undefined;
		current.updatedAt = Date.now();
	});

	pi.on("model_select", (_event, ctx) => {
		ensureState(ctx);
	});

	pi.on("thinking_level_select", (_event, ctx) => {
		ensureState(ctx);
	});

	pi.on("agent_end", (_event, ctx) => {
		const current = ensureState(ctx);
		current.updatedAt = Date.now();
		current.messageOpen = false;
		current.toolName = undefined;
		if (current.role === "worker") {
			current.phase = "complete";
			current.completedAt = current.updatedAt;
		} else {
			current.phase = "waiting";
		}
	});

	pi.on("tool_call", (event) => {
		if (event.toolName !== "task") return;
		const input = (event as { input?: Record<string, unknown> }).input;
		if (!input) return;
		const record = (name: unknown, agent: unknown): void => {
			if (typeof name === "string" && name) {
				nameToAgent.set(name, typeof agent === "string" && agent ? agent : "task");
			}
		};
		const tasks = input.tasks;
		if (Array.isArray(tasks)) {
			for (const item of tasks) {
				if (item && typeof item === "object") {
					record((item as Record<string, unknown>).name, (item as Record<string, unknown>).agent);
				}
			}
		} else {
			record(input.name, input.agent);
		}
	});

	pi.on("session_shutdown", (_event, ctx) => {
		stopUi(ctx);
		if (state?.role === "main") {
			registry.mainSessionId = undefined;
		}
		removeCurrentState();
	});
}
