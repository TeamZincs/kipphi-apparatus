/**
 * 只放**跨模块**的东西：当前谱面、操作列表、选中的判定线、播放器实例。
 *
 * 播放器实例本身在这里（桌面端 `store.ts` 也是这么放的），但它的时间 /
 * 播放状态 / 控制条可见性仍是页面私有的，不要塞进来。
 */
import { writable } from '@graints/runtime';

import { Chart, JudgeLine, KPAError, Op } from 'kipphi';
import type { Player } from 'kipphi-player';
import type { EventSequenceEditors, NotesEditor } from '@kpa/canvas';

import { getChartProject } from './background';
import { isTauri } from './tauri';

/** 当前谱面 */
export let chart: Chart | null = null;
export let operationList: Op.OperationList | null = null;

/** 播放资源（示例谱面没有） */
export let musicUrl: string | null = null;
export let illustration: ImageBitmap | null = null;

/** 当前谱面 id（贴图 / 视频 / 着色器要从这个目录读） */
export let chartId: string | null = null;

/**
 * 播放器实例。
 *
 * 面板要直接改 `player.textureMapping`（换贴图要立刻生效），所以放在这里
 * 而不是只留在页面里 —— 桌面端 `store.ts` 也是同样的做法。
 */
export let player: Player | null = null;

/**
 * 音符编辑器。功能页的曲线填充要读默认音符配置、当前判定线，并把
 * ghost 预览写进画布；和桌面端一样放 store 里跨面板共享。
 */
export let notesEditor: NotesEditor | null = null;

export function setNotesEditor(instance: NotesEditor | null): void {
    notesEditor = instance;
}

/*
 * ---------- 播放器设置 ----------
 *
 * 和桌面端 `store.ts` 里的同名同义：移动端之前完全没有这几项，
 * 设置页也就无从展示。
 */
export const playerShowsUI = writable(true);
export const playerShowsLineID = writable(false);
export const playerHitEffectNoFollows = writable(true);
export const playerShowsCurve = writable(false);

/** 把这几个设置推给播放器（`setPlayer` 之后也要调一次） */
/**
 * 重画一帧 —— `receive()` 之前什么也不做。
 *
 * `Player.create()` 之后、`receive(chart)` 之前，`player.chart` 还是
 * undefined，而 `render()` 内部要读 `chart.timeCalculator`。而编辑器的设置
 * （显示 UI / 判定线 ID…）正是**建好 player 立刻**就写进去的，那一刻谱面还
 * 没交过去 —— 直接 `render()` 会抛
 * `Cannot read properties of undefined (reading 'timeCalculator')`。
 */
function refreshPlayer(): void {
    if (player && player.chart) player.render();
}

function applyPlayerSettings(): void {
    if (!player) return;

    player.showsInfo = playerShowsUI.get();
    player.showsLineID = playerShowsLineID.get();
    player.hitEffectNoFollows = playerHitEffectNoFollows.get();
    player.showsLineCurve = playerShowsCurve.get();
    refreshPlayer();
}

playerShowsUI.subscribe((value) => {
    if (!player || player.showsInfo === value) return;

    player.showsInfo = value;
    player.render();
});

playerShowsLineID.subscribe((value) => {
    if (!player || player.showsLineID === value) return;

    player.showsLineID = value;
    player.render();
});

playerHitEffectNoFollows.subscribe((value) => {
    if (player) player.hitEffectNoFollows = value;
});

playerShowsCurve.subscribe((value) => {
    if (player) player.showsLineCurve = value;
});

/**
 * 事件画布（`EventSequenceEditors`）。
 *
 * 面板里要"跳到某个模板缓动的画布"（`changeTypeActively("easing")` +
 * 改 `easing.target`），得能摸到这个实例 —— 它原本只是页面里的局部变量。
 */
export let eventSequenceEditors: EventSequenceEditors | null = null;

export function setEventSequenceEditors(
    instance: EventSequenceEditors | null,
): void {
    eventSequenceEditors = instance;
}

/**
 * 离开谱面时断开所有模块级引用。
 *
 * 移动端以前完全没有清理：退出后播放器、`Chart`、objectURL 和音频 Blob
 * 会一直留到下次打开谱面（甚至一直留到进程结束）。这里只负责**引用和资源**；
 * 播放器本身要先由页面 `destroy()`。
 */
export function releaseChartRefs(): void {
    if (musicUrl) {
        URL.revokeObjectURL(musicUrl);
        musicUrl = null;
    }

    if (illustration) {
        try {
            illustration.close();
        } catch {
            // 已经关过 / 不是 ImageBitmap，忽略
        }

        illustration = null;
    }

    setPlayer(null);
    setNotesEditor(null);
    setEventSequenceEditors(null);
    operationList = null;
    chart = null;
    chartId = null;
}

/** 页面创建 / 销毁播放器时写入 */
export function setPlayer(instance: Player | null): void {
    player = instance;
    applyPlayerSettings();
}

/** 当前选中的判定线（编辑器与判定线列表共用） */
export const selectedLineId = writable<number | null>(null);

/**
 * 左滑露出操作按钮的那一行（同一时刻只允许一行展开）。
 *
 * 递归组件之间没法靠 props 传递"谁开着"，放在这里最简单。
 */
export const openLineId = writable<number | null>(null);

/**
 * 正在编辑属性的判定线（左滑的「设定」按钮写它）。
 *
 * 和 `openLineId` 分开：那个是"哪一行露出了操作按钮"，这个是"打开了哪个
 * 属性面板"。写完立刻被页面消费掉（置回 null），避免重复触发。
 */
export const editingLineId = writable<number | null>(null);

/**
 * 谱面加载完成的信号（每次 `loadChart` 成功就 +1）。
 *
 * `chart` 是模块级 `let`，赋值本身不会通知任何人；`JudgeLineList` 的 `$node`
 * 在挂载时就把 `chart.judgeLines` 读进缓存了，所以需要一个可订阅的信号让它重算。
 */
export const chartLoaded = writable(0);

export const lineOf = (id: number | null): JudgeLine | null =>
    chart && id !== null ? chart.judgeLines.find((line) => line.id === id) ?? null : null;

/**
 * 刷新 / 回流是**两件事**（跟桌面端 `store.ts`、Svelte 原版一致）：
 *
 *   · refresh —— 只重算每行的 x / y / θ / α / 速度这些随时间变的数值，播放时调；
 *   · reflow  —— 增删判定线、改父子关系之后重建列表结构，只在 `needsreflow` 时调。
 *
 * grain 的组件实例没有对外方法，父级没法像 Svelte 那样 `bind:this` 之后调
 * `child.update()`，所以改成子级自己登记、store 统一广播。
 */
const refreshHandlers = new Set<() => void>();

export function registerRefresh(handler: () => void): () => void {
    refreshHandlers.add(handler);

    return () => {
        refreshHandlers.delete(handler);
    };
}

let refreshing = false;

export function refreshAll(): void {
    if (refreshing) return;

    refreshing = true;

    try {
        for (const handler of refreshHandlers) handler();
    } finally {
        refreshing = false;
    }
}

const reflowHandlers = new Set<() => void>();

export function registerReflow(handler: () => void): () => void {
    reflowHandlers.add(handler);

    return () => {
        reflowHandlers.delete(handler);
    };
}

/** 正在广播中（防重入，见下） */
let reflowing = false;

/**
 * 广播一次全量回流。
 *
 * 防重入：每个登记方在刷新时都可能间接再触发一次 `reflowAll`（比如刷新里又
 * 派发了事件），不拦的话会叠成"刷新 → 广播 → 刷新"的环，把 grain 的循环保护打满。
 */
export function reflowAll(): void {
    if (reflowing) return;

    reflowing = true;

    try {
        for (const handler of reflowHandlers) handler();
    } finally {
        reflowing = false;
    }
}

/** 没接真实谱面时用的示例谱：3 条判定线，够点一圈 UI */
function buildDemoChart(): Chart {
    const demo = new Chart();

    operationList = new Op.OperationList(demo);

    for (let index = 0; index < 3; index += 1) {
        const line = new JudgeLine(demo);

        operationList.do(new Op.JudgeLineCreateOperation(demo, line));
    }

    return demo;
}

/**
 * 加载谱面。失败**抛错**，由页面决定怎么显示。
 *
 * 成功时这里会写好 `chart` / `operationList` / `musicUrl` / `illustration`，
 * 页面直接读这些 live binding 就行。
 */
export async function loadChart(id: string | null): Promise<void> {
    /*
     * 上一张谱面留下的解析警告不能带到这一张 —— `buffer` 是静态的，
     * 不在这里清就会越积越多，错误页也会显示别的谱面的问题。
     */
    KPAError.flush();

    if (isTauri() && id) {
        const project = await getChartProject(id);

        chartId = id;
        chart = project.chart;
        // `getChartProject` 默认给 Blob，播放器要 ImageBitmap
        illustration = project.illustration ? await createImageBitmap(project.illustration) : null;
        musicUrl = project.music ? URL.createObjectURL(project.music) : null;
        operationList = new Op.OperationList(chart);
    } else {
        // 浏览器里（或没带 id）：用示例谱面，方便在电脑上看 UI
        chartId = null;
        chart = buildDemoChart();
        illustration = null;
        musicUrl = null;
    }

    /*
     * 通知"谱面到位了"。
     *
     * 页面的 `<script>` 跑在加载之前，那时 `chart` 还是 `null` —— 挂在
     * `chart` 上的 `$node` / 列表全按空值求值过一次。没有这个信号，它们
     * 要等到用户第一次操作（`operationList` 发 do）才会重新算，
     * 表现就是"面板一进去全是空的，动手改了才出来"。
     */
    chartLoaded.set(chartLoaded.get() + 1);

    const first = chart.judgeLines[0];

    selectedLineId.set(first ? first.id : null);

    // 操作列表发来的 `needsreflow` 统一转成一次全量回流。
    // 必须挂在这里（operationList 刚建好），不能在组件里 `operationList?.addEventListener`：
    // 组件挂载时 operationList 还是 null，那一句会被直接跳过、再也不补。
    if (operationList) {
        operationList.addEventListener("needsreflow", () => reflowAll());
    }

    // 通知订阅者（判定线列表）谱面已经就位
    chartLoaded.set(chartLoaded.get() + 1);
}
