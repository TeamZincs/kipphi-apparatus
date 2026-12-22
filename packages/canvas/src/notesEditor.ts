import {
    Environment,
    HNList,
    JudgeLine,
    NNList,
    NNNList,
    NodeType,
    Note,
    NoteType,
    TC,
    TimeCalculator,
    beatsToTimeT,
    type NNNOrTail,
    type NNOrTail,
    type NoteDataKPA,
    Op as O,
    type RGB,
    type TimeT,
    NNNode,
    NoteNode,
} from "kipphi";
import "./polyfillSet";
import {
    Coordinate,
    drawLine,
    identity,
    Images,
    Matrix33,
    Respack,
    rgb,
} from "kipphi-player";
import { SelectionManager } from "./selectionManager";
import {
    describeBinding,
    DEFAULT_HOTKEYS,
    mainPasteKeys,
    resolveHotkey,
    type HotkeyAction,
    type HotkeyOverrides,
} from "./keybindings";
import { messages } from "./messages";
import {
    computeAttach,
    getCanvasCoordFromEvent,
    getOffsetCoordFromEvent,
    on,
} from "./util";
import { ButtonManager, type CanvasButton } from "./buttonManager";
import {
    drawBeatLabel,
    formatGridValue,
    insetRect,
    Magnifier,
    splitBeats,
    ZOOM_LEVELS,
} from "./magnifier";
import {
    DEFAULT_PALETTE,
    drawIconWithCount,
    scaleFont,
    type ButtonPalette,
} from "./ui";

/** 列表按钮：选中态和事件总览的层按钮一致（白底深字） */
const LIST_BUTTON_PALETTE: ButtonPalette = {
    ...DEFAULT_PALETTE,
    activeBackground: "#FFFFFF",
    activeForeground: "#111318",
};

const DRAWS_NN = true;
const COLOR_1 = "#66ccff";
const COLOR_2 = "#ffcc66";
const OFFSCREEN_HINT_OFFSET = 50;

/** 画布里的预览音符（拖动 / 粘贴 / 曲线填充 / 放置都用同一套字段） */
interface NoteGhost {
    type: NoteType;
    time: TimeT;
    /** hold 才有：结束时间 */
    endTime?: TimeT;
    positionX: number;
}

/** 放置中的音符预览：比普通 ghost 多一个“尾是否跟指针”的状态 */
interface PreviewGhost extends NoteGhost {
    holdFollow?: boolean;
}

/** 拖动开始时记录的音符原点 */
interface DragOrigin {
    positionX: number;
    startTime: TimeT;
}

/** `planMove` 计算出的单个音符目标 */
interface NoteMoveTarget {
    note: Note;
    positionX: number;
    startTime: TimeT;
    /** hold 才有 */
    endTime?: TimeT;
}

/** 拖动当前指针的原始坐标（中段拖动按抓取点做网格量化） */
interface DragPointer {
    x: number;
    beats: number;
}

export class KPAEvent extends Event {
    constructor(type: string) {
        super(type);
    }
}

class KPANoteSelectedEvent extends KPAEvent {
    constructor(public note: Note) {
        super("noteselected");
    }
}
class KPANoteScopselectedEvent extends KPAEvent {
    constructor(public notes: Set<Note>) {
        super("notescopeselected");
    }
}

interface KPANoteEventMap {
    noteselected: KPANoteSelectedEvent;
    notescopeselected: KPANoteScopselectedEvent;
    /** 点了「批量编辑」按钮：页面据此打开多音符面板 */
    multiedit: KPAEvent;
    /**
     * 竖向拖 / 滚轮推播放位置，页面据此 seek。
     *
     * 原生 `Event` + `Object.assign` 附加字段（不是自定义事件类），所以这里
     * 用交叉类型标注。
     */
    timescroll: Event & { deltaBeats: number };
    /** 画布里的换线按钮：页面同步 `selectedLineNumber` */
    targetchange: Event & { judgeLine?: { id: number } };
}

export enum NotesEditorState {
    /** 漫游 */
    select,
    /** 已选中 */
    selecting,
    /** 添加Note */
    edit,
    /** 正要范围选取 */
    selectScope,
    /** 已选取范围 */
    selectingScope,
    /** 拖拽（？） */
    flowing,
    placingHold,
}

class HoldTail {
    constructor(public note: Note) {}
}

/** 将一个拍数三元组转换为i:n/d */
const timeToString = (time: TimeT) => {
    return `${time[0]}:${time[1]}/${time[2]}`;
};

export enum SelectState {
    none,
    extend,
    replace,
    exclude,
}

/** R 键放 Hold 的模式（设置里可切换） */
export type HoldKeyMode = "rpe" | "drag";

export type LTWH = [l: number, t: number, w: number, h: number];

const key2NoteMap = {
    q: NoteType.tap,
    w: NoteType.drag,
    e: NoteType.flick,
    r: NoteType.hold,
};

export class NotesEditor extends EventTarget {
    context: CanvasRenderingContext2D;
    private _target: JudgeLine;
    targetNNList?: NNList;

    /**
     * R 键放 Hold 的模式。
     *
     * - `rpe`（默认）：按一下放头，再按一下放尾
     * - `drag`：按住 R + 鼠标按下放头，松开放尾
     */
    holdKeyMode: HoldKeyMode = "rpe";

    get target(): JudgeLine {
        return this._target;
    }

    set target(line: JudgeLine) {
        if (this._target === line) return;

        this.clearBodyDragState();
        this._target = line;
        // 切换判定线后回到 `*`（显示该线全部音符）
        this.targetNNList = null;
    }

    /** RPE 模式下已经放了头、正在等第二次 R 放尾 */
    private rpeHoldActive = false;

    /**
     * 用户在设置里改过的键位（`HotkeyAction` → 绑定）。
     *
     * 只放覆盖项，没改的仍走 `DEFAULT_HOTKEYS`。
     */
    hotkeyOverrides: HotkeyOverrides = {};

    // begin 网格参数，可配置
    /** PosX=0的实际横坐标 */
    positionBasis: number;
    positionRatio: number;
    positionGridSpan: number;
    positionSpan: number;
    timeRatio: number;
    timeGridSpan: number;
    timeSpan: number = 4;

    /**
     * 轴向锁定：
     *   · `"time"` —— 允许滑动时间（滚轮/拖动改时间），横向锁住；
     *   · `"x"`    —— 时间锁住，只允许横向平移。
     */
    /**
     * 轴向锁定：
     *   · `"time"` —— 只滚时间；
     *   · `"x"`    —— 只滚横向；
     *   · `"free"` —— 按手势方向自动判：与某一轴夹角 < 20° 就锁那一轴，
     *                否则两轴同时平移（默认）。
     */
    panAxis: "time" | "x" | "free" = "free";

    /**
     * 滚轮方向是否反过来（桌面端全局设置 `KPASettings.useRpeWheel`）。
     * 由页面透传，编辑器不自己读设置。
     */
    wheelReversed = false;

    /**
     * 轴向拖动（select 模式下点空白处按住拖）。
     *
     * 拖什么由 `panAxis` 决定：
     *   · `"time"` —— 竖向拖 = 时间前后（派发 `timescroll`，页面去 seek）
     *   · `"x"`    —— 横向拖 = 左右平移（改 `positionBasis`）
     */
    private pan: {
        startPixelX: number;
        startPixelY: number;
        lastY: number;
        basis: number;
        /** `"free"` 模式下这一次拖动锁定的轴（定一次，拖动期间不变） */
        axis?: "x" | "time" | "free";
    } | null = null;

    private panBy(y: number, pixelX: number, pixelY: number): void {
        const pan = this.pan;

        if (!pan) return;

        const axis =
            this.panAxis === "free"
                ? this.freePanAxis(pan, pixelX, pixelY)
                : this.panAxis;

        // `"free"` 模式下位移还太小，方向未定 —— 这一帧先不动
        if (!axis) return;

        // 时间轴：`y` 是模型单位（拍数），直接加即可
        if (axis !== "x") {
            const deltaBeats = -(y - pan.lastY);

            pan.lastY = y;

            if (Math.abs(deltaBeats) > 1e-6) this.scrollTimeBy(deltaBeats);
        }

        if (axis !== "time") {
            /*
             * 横轴必须用**位图像素**的位移。
             *
             * 用模型 x 会自激：`matrixInverted` 里含 `positionBasis` 的平移，
             * 拖动改了 basis → 同一个屏幕点解出来的 x 也变 → 下一次计算再改
             * basis → 两个位置来回闪。
             */
            this.positionBasis = pan.basis + (pixelX - pan.startPixelX);
            this.draw(this.lastBeats);
        }
    }

    /**
     * `"free"` 模式下按**起始段的手势方向**决定这一次拖动锁哪个轴。
     *
     * 只判定一次，之后锁定到拖动结束 —— 每帧重算会在 20° 边界附近来回跳，
     * 表现为"滚着滚着突然换方向"。
     */
    private freePanAxis(
        pan: NonNullable<typeof this.pan>,
        pixelX: number,
        pixelY: number,
    ): "x" | "time" | "free" | null {
        if (pan.axis) return pan.axis;

        const dx = Math.abs(pixelX - pan.startPixelX);
        const dy = Math.abs(pixelY - pan.startPixelY);

        // 位移太小，方向不可信（刚按下时的抖动）
        if (Math.hypot(dx, dy) < 6) return null;

        const angle = (Math.atan2(dy, dx) * 180) / Math.PI;
        // 与横轴 / 纵轴的夹角（都取锐角）
        const fromX = Math.min(angle, 180 - angle);
        const fromY = Math.abs(angle - 90);

        pan.axis = fromX < 20 ? "x" : fromY < 20 ? "time" : "free";

        return pan.axis;
    }

    /**
     * 按住音符类型按钮时记下类型：松手若已滑到画布上，就在那里放一个 note
     * （松手仍在按钮上则只是普通点击，见 `toolbarButtons()` 的 `onRelease`）。
     */
    private dragPlaceType: NoteType | null = null;

    /**
     * 通过**音符类型按钮**进入 edit 之前的模式。
     *
     * 这种"按一下按钮、放一个音符"是一次性的，放完应该回到原来的模式；
     * 直接在 edit 模式里连点的（没有经过按钮）则留在 edit，方便连着放。
     */
    private modeBeforeEdit: NotesEditorState | null = null;

    /** 松手时指针是否落在画布内（拖出即放只有在画布内才真的放） */
    private pointerInsideCanvas = false;

    /** 当前主指针 id；多指时只认第一根按下的指针，避免副手打断手势 */
    private activePointerId: number | null = null;

    /**
     * 第二根按在小窗倍数按钮上的指针 id。
     *
     * 小窗只在按住元素时出现，所以倍数按钮只能由另一根手指按 ——
     * 主指针继续拖元素，副指针单独走按钮的 press / release。
     */
    private zoomPointerId: number | null = null;

    /** 这次按下落在工具栏按钮上（松手时不再走画布逻辑） */
    private toolbarPressed = false;

    /** 点了"粘贴"按钮，等着在画布上点目标位置 */
    private pendingPaste = false;
    padding: number;
    // end

    timeGridColor = "rgb(120, 255, 170)";
    positionGridColor = "rgb(255, 170, 120)";


    /** 用于范围选取框的颜色 */
    scopingColor = "#FAA";
    noteWidth: number = 54;
    noteHeight: number = 10;

    state: NotesEditorState;
    lastSelectState: SelectState = SelectState.extend;
    /**
     * 范围选择的合并方式。
     *
     * 原来只有"按住 Shift"这条入口会设它，按钮入口没设 → `undefined`，
     * 松手时 `switch (selectState)` 一个分支都不命中，"范围选择一直用不了"。
     */
    selectState: SelectState = SelectState.extend;

    noteType: NoteType;
    noteAbove: boolean = true;

    // begin 可以访问的接口，但是基本上不配置
    /** 多选选中的Note */
    notesSelection: Set<Note>;
    /** 剪切板 */
    clipboard: Set<Note>;
    /** 当前选中的Note */
    selectedNote: Note = null;

    /**
     * 拖动开始时的横位置快照（多选联动用）。
     *
     * 按下时如果被按的音符在 `notesSelection` 里，整批一起动：每个音符按
     * 「自己的起点 + 同一个偏移」走，不能各自累加（那样间距会被拉歪）。
     * `null` 表示这次只拖一个。
     */
    private dragGroupStart: Map<Note, DragOrigin> | null = null;

    /**
     * 拖动期间的**预览位置**（ghost）：音符 -> 目标 `NoteGhost`。
     *
     * 拖动时**不提交操作**，只在 `draw` 里按这张表画半透明副本、并隐藏真实
     * 音符；松手时一次性发 `ComplexOperation`。每帧都提交会让撤销栈里塞进
     * 几百条，撤销一次只挪一像素。
     */
    private dragGhost: Map<Note, NoteGhost> | null = null;

    /** 放大镜：按住音符时放大主视图 + 侧边局部视图 */
    readonly magnifier = new Magnifier();

    /**
     * 主视图放大时的缩放中心（按下那一刻的位置）。
     *
     * 局部视图用 `magnifier.anchor` 跟手，主视图必须用这个固定值 ——
     * 否则视野会跟着节点一起跑（自激）。
     */
    private zoomAnchor: { x: number; y: number } | null = null; // 取消弱引用的使用

    /**
     * 缩放中心在画布上的**屏幕位置**（按下那一刻，锁死）。
     *
     * 不能用 `magnifier.pointer`：那个拖动时每帧更新（局部视图靠它选角落），
     * 拿它当缩放中心会让画面跟着鼠标一起跑 —— 表现为"元素飞到对侧"。
     */
    private zoomPointer: { x: number; y: number } | null = null;

    /**
     * `matrix` 生成时用的视野起点（拍）。
     *
     * 网格要和节点严格同源，所以一律用这个值算 `time - matrixBeats`，而不是
     * 方法参数 `beats` —— 两者在某些调用路径下会差一拍两拍。
     */
    private matrixBeats = 0;

    /** 拖到边缘 1/6 时自动滚动视野（设置面板里可以关掉） */
    edgeScrollEnabled = true;

    /** 当前滚动方向（`-1` / `0` / `1`）× 强度，横向 / 纵向各一份 */
    private edgeScrollX = 0;
    private edgeScrollY = 0;
    private edgeScrollRaf = 0;
    private edgeScrollLast = 0;

    // end

    showsNNNListAttachable: boolean = true;

    /**
     * 画布底色。
     *
     * 页面按主题设置（暗色 `rgb(40,40,40)` / 亮色浅灰），默认沿用原来的
     * `#333d`，不设置时行为不变。
     */
    backgroundColor = "#333d";
    timeDivisor: number = 4;

    /** 默认的Note配置，一般暴露给音符编辑器 */
    defaultNoteConfig = {
        alpha: 255,
        isFake: 0,
        size: 1.0,
        speed: 1.0,
        absoluteYOffset: 0,
        visibleBeats: undefined as number,
        tintHitEffects: undefined as RGB,
        tint: undefined as RGB,
        judgeSize: 1.0,
        isAbove: 0 | 1,
    };

    // 私有属性我全给写后边了，请翻到最末尾
    // 你问我为啥？我也不知道（

    /** 编辑器的逻辑宽高：按钮、字体和 clippingRect 都使用这个坐标系 */
    private get logicalWidth(): number {
        return this.clippingRect[2];
    }

    private get logicalHeight(): number {
        return this.clippingRect[3];
    }

    /**
     * 位图分辨率 / 逻辑分辨率。
     *
     * 页面把 canvas.width 设为逻辑宽 × DPR 后，这里自动得到 DPR；
     * 没设置时（例如测试环境）为 1，行为与原来一致。
     */
    private get pixelRatio(): number {
        return this.logicalWidth > 0 ? this.canvas.width / this.logicalWidth : 1;
    }

    /** 把 context 复位到逻辑屏幕坐标系（绘制按钮 / 放大镜等屏幕空间 UI） */
    private setScreenTransform(): void {
        const ratio = this.pixelRatio;

        this.context.setTransform(ratio, 0, 0, ratio, 0, 0);
    }

    constructor(
        public canvas: HTMLCanvasElement,
        public clippingRect: LTWH,
        public operationList: O.OperationList,
        public respack: Respack,
        /** 对应应用 package.json 里注入的版本号，只用于左下角水印 */
        public appVersion = "?",
    ) {
        super();
        this.selectionManager = new SelectionManager();
        this.notesSelection = new Set();
        this.padding = 10;
        this.targetNNList = null;
        this.state = NotesEditorState.select;
        this.wasEditing = false;
        this.positionBasis = 0;
        this.positionGridSpan = 135;
        this.positionSpan = 1350;
        this.timeGridSpan = 1;
        this.noteType = NoteType.tap;

        this.elementMatrix = identity.scale(
            this.canvas.clientWidth / this.canvas.width,
            this.canvas.clientHeight / this.canvas.height,
        );
        this.elementMatrixInverted = this.elementMatrix.invert();

        const resizeObserver = new ResizeObserver(() => {
            this.elementMatrix = identity.scale(
                this.canvas.clientWidth / this.canvas.width,
                this.canvas.clientHeight / this.canvas.height,
            );
            this.elementMatrixInverted = this.elementMatrix.invert();
        });
        resizeObserver.observe(this.canvas);

        this.context = this.canvas.getContext("2d");

        on(
            ["pointerdown"],
            this.canvas,
            (event) => {
                if (this.activePointerId !== null) {
                    // 小窗显示时允许第二根手指按倍数按钮，不打断主指针的拖动
                    if (this.zoomPointerId === null && this.magnifier.active) {
                        const point = this.pointerInBitmap(event);

                        if (this.zoomButtons.press(point.x, point.y) !== null) {
                            this.zoomPointerId = event.pointerId;
                            try {
                                this.canvas.setPointerCapture(event.pointerId);
                            } catch {
                                // 不支持 pointer capture 的环境退化为普通事件
                            }
                            this.draw(this.lastBeats);
                        }
                    }

                    return;
                }

                this.activePointerId = event.pointerId;
                try {
                    this.canvas.setPointerCapture(event.pointerId);
                } catch {
                    // 不支持 pointer capture 的环境退化为普通事件
                }

                this.downHandler(event);
            },
            { passive: false },
        );
        /*
         * 指针离开画布：**轴向拖动要中断**。
         *
         * 捕获期间 pointerleave 会延迟到松手之后，真正的中断由 pointercancel 负责。
         */
        on(["pointerleave"], this.canvas, () => {
            if (this.activePointerId !== null) return;

            if (this.pan) {
                this.pan = null;
                this.draw();
            }

            this.stopEdgeScroll();
        });
        on(["pointercancel"], this.canvas, (event) => {
            if (this.zoomPointerId !== null && event.pointerId === this.zoomPointerId) {
                this.zoomButtons.release(-1, -1);
                this.zoomPointerId = null;

                return;
            }

            if (
                this.activePointerId !== null &&
                event.pointerId !== this.activePointerId
            ) {
                return;
            }

            this.activePointerId = null;
            if (this.zoomPointerId !== null) {
                // 保留 id，等副指针自己的 pointerup 来收尾，别让它落到画布逻辑里
                this.zoomButtons.release(-1, -1);
            }
            this.toolbarPressed = false;
            this.preview = null;
            this.pasteGhosts = [];
            this.rpeHoldActive = false;
            this.dragGhost = null;
            this.dragGroupStart = null;
            this.bodyGrip = null;
            this.wholeHold = null;
            this.pan = null;
            this.stopEdgeScroll();
            this.draw(this.lastBeats);
        });
        on(["pointerup"], this.canvas, (event) => {
            if (this.zoomPointerId !== null && event.pointerId === this.zoomPointerId) {
                const point = this.pointerInBitmap(event);

                this.zoomPointerId = null;
                this.zoomButtons.release(point.x, point.y);
                this.draw(this.lastBeats);

                return;
            }

            if (
                this.activePointerId !== null &&
                event.pointerId !== this.activePointerId
            ) {
                return;
            }

            this.activePointerId = null;
            if (this.zoomPointerId !== null) {
                // 保留 id，等副指针自己的 pointerup 来收尾，别让它落到画布逻辑里
                this.zoomButtons.release(-1, -1);
            }
            this.upHandler(event);
        });
        on(
            ["pointermove"],
            this.canvas,
            (event) => {
                if (
                    this.activePointerId !== null &&
                    event.pointerId !== this.activePointerId
                ) {
                    return;
                }

                // 触摸没有悬停：没有主指针在按时的 touch pointermove 直接忽略
                if (
                    this.activePointerId === null &&
                    event.pointerType === "touch"
                ) {
                    return;
                }

                this.moveHandler(event);
                // 放置预览跟着指针走（下一行的 draw 监听器会把它画出来）
                this.movePreview();
            },
            { passive: false },
        );
        on(
            ["pointerdown", "pointermove"],
            this.canvas,
            (event) => {
                if (
                    this.activePointerId !== null &&
                    event.pointerId !== this.activePointerId
                ) {
                    return;
                }

                if (this.drawn) {
                    return;
                }
                this.draw();
            },
        );

        // 滚轮缩放时间轴：**编辑器自己处理**，页面不用再管（播放器的滚轮除外）。
        // `ctrlKey` 留给页面切换判定线，这里直接放行。
        // 挂在父容器上而不是 canvas 本身：画布可能被同层的浮层盖住（播放器画布、
        // 视频层…），那样 canvas 永远收不到 wheel。挂在容器上，事件照旧冒泡上来。
        (this.canvas.parentElement ?? this.canvas).addEventListener(
            "wheel",
            (event) => this.wheelHandler(event),
            { passive: false },
        );

        this.canvas.addEventListener("mouseenter", () => {
            this.mouseIn = true;
        });
        this.canvas.addEventListener("mouseleave", () => {
            this.mouseIn = false;
        });
        window.addEventListener("keydown", (e: KeyboardEvent) => {
            // 踩坑：Canvas不能获得焦点
            this.keyDownHandler(e);
        });
        window.addEventListener("keyup", (e: KeyboardEvent) => {
            if (e.key === "Shift") {
                if (
                    this.state === NotesEditorState.selectScope ||
                    this.state === NotesEditorState.selectingScope
                ) {
                    this.state = NotesEditorState.select;
                    this.selectState = SelectState.none;
                    this.draw();
                }
            } else if (
                e.key.toLowerCase() === "r" &&
                this.holdKeyMode === "drag" &&
                this.state === NotesEditorState.placingHold &&
                !this.preview
            ) {
                // RPE 模式靠“再按一次 R”收尾，不能被 keyup 清掉；
                // drag 模式没有按住画布时松手 R 才退出待放置状态
                this.state = NotesEditorState.select;
                this.selectState = SelectState.none;
                this.draw();
            }
        });

        this.updateMatrix();
    }
    override addEventListener<T extends keyof KPANoteEventMap>(
        type: T,
        listener: (event: KPANoteEventMap[T]) => void,
        options?: EventListenerOptions,
    ): void {
        super.addEventListener(type, listener, options);
    }

    // 中段以抓取点为原点，头尾仍沿用各自的拖动逻辑。
    private bodyGrip: { x: number; y: number } | null = null;
    private wholeHold: Note | null = null;

    private clearBodyDragState(): void {
        this.wholeHold = null;
        this.bodyGrip = null;
        this.dragGhost = null;
        this.dragGroupStart = null;
    }

    private planMove(
        notes: readonly Note[],
        dx: number,
        ticks: number,
    ): NoteMoveTarget[] {
        if ((!dx && !ticks) || notes.length === 0) return [];

        const divisor = this.timeDivisor * this.gridSubdivision();
        if (!(divisor > 0)) return [];

        const step: TimeT = TC.validateIp([
            0,
            Math.abs(ticks) * this.timeGridSpan,
            divisor,
        ]);
        const shift = (time: TimeT): TimeT =>
            ticks < 0 ? TC.vsub(time, step) : TC.vadd(time, step);
        const moves: NoteMoveTarget[] = [];

        for (const note of notes) {
            const list = note.parentNode?.parentSeq;
            if (
                !list ||
                list.parentLine !== this.target ||
                (this.targetNNList && list !== this.targetNNList)
            )
                return [];

            const startTime = shift(note.startTime);
            const isHold = note.type === NoteType.hold;
            const endTime = isHold ? shift(note.endTime) : startTime;

            // 整组选区一起拒绝，避免部分越界时破坏相对位置。
            if (
                TC.toBeats(startTime) < 0 ||
                TC.toBeats(endTime) > this.operationList.chart.effectiveBeats
            )
                return [];

            moves.push({
                note,
                positionX: note.positionX + dx,
                startTime,
                ...(isHold ? { endTime } : {}),
            });
        }

        return moves;
    }

    private ghostMapFromMoves(
        moves: readonly NoteMoveTarget[],
    ): Map<Note, NoteGhost> {
        const ghosts = new Map<Note, NoteGhost>();

        for (const move of moves) {
            ghosts.set(move.note, {
                type: move.note.type,
                time: move.startTime,
                ...(move.endTime ? { endTime: move.endTime } : {}),
                positionX: move.positionX,
            });
        }

        return ghosts;
    }

    /** 生成的 ghost 里任何 Hold 出现 start >= end 就整份丢弃 */
    private isValidDragGhost(ghost: Map<Note, NoteGhost>): boolean {
        for (const target of ghost.values()) {
            if (target.type !== NoteType.hold) continue;

            if (
                target.endTime === undefined ||
                !TC.gt(target.endTime, target.time)
            ) {
                return false;
            }
        }

        return true;
    }

    /** 非法 ghost 不覆盖旧的 `dragGhost`，保持上一次合法预览 */
    private applyDragGhost(ghost: Map<Note, NoteGhost>): void {
        if (!this.isValidDragGhost(ghost)) return;

        this.dragGhost = ghost;
    }

    private applyMove(moves: readonly NoteMoveTarget[]): void {
        if (moves.length === 0) return;

        const operations: O.Operation[] = [];
        for (const move of moves) {
            if (move.positionX !== move.note.positionX) {
                operations.push(
                    new O.NotePropChangeOperation(
                        move.note,
                        "positionX",
                        move.positionX,
                    ),
                );
            }
        }

        // 纯横移不必重建音符时间索引。
        const shiftsTime = moves.some(
            (m) =>
                !TC.eq(m.startTime, m.note.startTime) ||
                (m.endTime !== undefined && !TC.eq(m.endTime, m.note.endTime)),
        );
        this.submitMoves(operations, shiftsTime ? moves : []);
        this.draw(this.lastBeats);
    }

    private moveByKey(e: KeyboardEvent): void {
        if (
            e.repeat ||
            e.isComposing ||
            e.ctrlKey ||
            e.metaKey ||
            e.altKey ||
            e.shiftKey ||
            !this.canvas.isConnected ||
            this.pan ||
            this.toolbarPressed ||
            this.preview ||
            this.pendingPaste ||
            this.dragPlaceType ||
            this.dragGhost ||
            (this.state !== NotesEditorState.select &&
                this.state !== NotesEditorState.selectScope)
        )
            return;

        const step = this.positionGridSpan / this.gridSubdivision();
        const dx =
            e.key === "ArrowLeft" ? -step : e.key === "ArrowRight" ? step : 0;
        const ticks = e.key === "ArrowUp" ? 1 : e.key === "ArrowDown" ? -1 : 0;

        // 有单选就调单选；没有单选才退回到框选集合。
        const notes = this.selectedNote
            ? [this.selectedNote]
            : [...this.notesSelection];

        this.applyMove(this.planMove(notes, dx, ticks));
    }

    keyDownHandler(e: KeyboardEvent) {
        console.log("Key down:", e.key);
        if (e.key.startsWith("Arrow") && e.defaultPrevented) return;
        if (!this.mouseIn) {
            return;
        }
        if (document.activeElement !== document.body) {
            return;
        }
        e.preventDefault();

        if (e.key === "Escape") {
            if (
                this.rpeHoldActive ||
                this.preview ||
                this.state === NotesEditorState.placingHold
            ) {
                this.cancelHoldPlacement();
            }

            return;
        }

        if (e.key === "Shift") {
            if (
                this.state === NotesEditorState.selectScope ||
                this.state === NotesEditorState.selectingScope
            ) {
                return;
            }
            this.state = NotesEditorState.selectScope;
            this.selectState = this.lastSelectState;
            this.draw();
            return;
        }
        // 桌面端：D 放大一级、A 缩小一级（焦点不在画布时上面已经 return 了）
        if (e.key.toLowerCase() === "d") {
            this.stepZoom(1);

            return;
        }

        if (e.key.toLowerCase() === "a") {
            this.stepZoom(-1);

            return;
        }

        /*
         * 复制粘贴走键位表（`keybindings.ts`）：
         *
         * - `Ctrl+C` 复制
         * - `Ctrl+V` 粘贴（保留源） / `Ctrl+X` 粘贴后删源
         * - 加 `Alt` = 强制保持原序列，加 `Shift` = 强制聚合到当前序列
         * - 都不加 = 智能：剪贴板全来自当前 NNList 就直接粘，否则先按聚合处理
         *
         * 裸 `V` / `X` / `C` **不再响应** —— 单键太容易误触，且这里本来就有
         * `q`/`w`/`e`/`r` 一堆无修饰键。
         */
        const hotkey = resolveHotkey(e, this.hotkeyOverrides);

        if (hotkey) {
            if (hotkey === "copy") this.copy();
            else this.pasteByHotkey(hotkey);

            this.draw();

            return;
        }

        if (e.key.startsWith("Arrow")) {
            this.moveByKey(e);
            return;
        }

        switch (e.key.toLowerCase()) {
            case "q":
            case "w":
            case "e":
                if (e.ctrlKey) {
                    return;
                }
                const noteType = key2NoteMap[e.key.toLowerCase()];

                const startTime: TimeT = this.pointedTime;
                const endTime: TimeT =
                    noteType === NoteType.hold
                        ? this.defaultHoldEnd(startTime)
                        : [...startTime];

                const createOptions: NoteDataKPA = {
                    ...this.defaultNoteConfig,
                    endTime: endTime,
                    startTime: startTime,
                    positionX: this.pointedPositionX,
                    above: this.noteAbove ? 1 : 0,
                    speed: this.targetNNList?.speed || undefined,
                    type: noteType,
                } as NoteDataKPA;
                const note = Note.fromKPAJSON(
                    createOptions,
                    this.operationList.chart,
                    "",
                ); // 这里只能用visibleBeats创建，因此不需要tc
                // this.editor.chart.getComboInfoEntity(startTime).add(note)
                this.operationList.tryDo(
                    () =>
                        new O.NoteAddOperation(
                            note,
                            this.target.getNode(note, true),
                        ),
                );
                break;
            case "r":
                if (e.repeat || e.ctrlKey || e.metaKey || e.altKey) return;

                if (this.holdKeyMode === "rpe") {
                    // RPE 式：第一次 R 放头，第二次 R 放尾
                    if (this.rpeHoldActive) {
                        this.commitPreview();

                        return;
                    }

                    if (
                        this.state !== NotesEditorState.select &&
                        this.state !== NotesEditorState.edit
                    ) {
                        return;
                    }

                    if (
                        !this.pointedTime ||
                        this.pointedPositionX === undefined
                    ) {
                        return;
                    }

                    this.pointerInsideCanvas = true;
                    this.rpeHoldActive = true;
                    this.state = NotesEditorState.placingHold;
                    this.preview = {
                        type: NoteType.hold,
                        time: this.pointedTime,
                        endTime: this.pointedTime,
                        positionX: this.pointedPositionX,
                        holdFollow: true,
                    };
                    break;
                }

                // drag 式：进入待放置，鼠标按下放头、松开放尾
                if (
                    this.state !== NotesEditorState.select &&
                    this.state !== NotesEditorState.edit
                ) {
                    return;
                }
                this.state = NotesEditorState.placingHold;
                break;
        }
        this.draw();
    }
    moveHandler(event: PointerEvent) {
        const [offsetX, offsetY] = getOffsetCoordFromEvent(event, this.canvas);
        const canvasCoord = (this.canvasPoint = new Coordinate(offsetX, offsetY)
            .mul(this.elementMatrixInverted)
            .mul(this.canvasMatrixInverted));

        // 边缘自动滚动：指针停在上下 1/6 就持续滚（和拖动同时进行）
        this.updateEdgeScroll(event);

        // 正在轴向拖动：只做平移，不做吸附/选中
        if (this.pan) {
            const { y } = canvasCoord.mul(this.matrixInverted);

            const pointer = this.pointerInBitmap(event);

            this.panBy(y, pointer.x, pointer.y);

            return;
        }

        this.applyDragAt(canvasCoord);
    }

    /**
     * 指针 → 世界坐标 → 吸附 → 提交操作。
     *
     * 拖动和**边缘自动滚动**共用：滚动时视野变了，得按同一个 `canvasPoint`
     * 重新算一次，节点才会一直待在手指下面。
     *
     * 用**实时**的矩阵逆 —— 放大动画里比例每帧都在变，快照会过期。
     * 锚点是固定的（`zoomAnchor`），矩阵不依赖输入，所以不会形成反馈闭环。
     */
    private applyDragAt(canvasCoord: Coordinate): void {
        const { x, y } = canvasCoord.mul(this.matrixInverted);

        // 横向同理：放大后画出来的细分线也要能吸附
        const positionStep =
            this.positionGridSpan / this.gridSubdivision();

        this.pointedPositionX = Math.round(x / positionStep) * positionStep;
        const accurateBeats = y + this.lastBeats;
        const attached = computeAttach(this.attachableTimes, accurateBeats);
        const timeT: TimeT = this.timeMap.get(attached);
        this.pointedTime = timeT;

        /*
         * 局部视图要跟着指针走：不刷新的话，按住拖走以后小窗口还停在原地，
         * 看到的是一块空白。这里只更新锚点（`track` 不动档位 / 动画）。
         *
         * 传**原始**坐标而不是吸附后的 `pointedPositionX` / `attached`：
         * 否则小窗里的球会被拽到网格上，只有纵向自由。
         */
        this.magnifier.track({ x, y: accurateBeats }, this.canvasPoint);

        switch (this.state) {
            case NotesEditorState.selecting:
                if (!this.selectedNote) {
                    console.warn(
                        "Unexpected error: selected note does not exist",
                    );
                    break;
                }

                // 只更新预览，**不提交** —— 松手时 `commitDrag` 一次性发操作
                this.updateDragGhost(
                    timeT,
                    !!this.bodyGrip,
                    { x, beats: accurateBeats },
                );
        }
    }

    /**
     * 把当前指针位置换算成 ghost（预览位置），不碰真实数据。
     *
     * 普通拖动：多选时每个音符 = **自己的起点** + 同一个偏移；
     * 中段拖动（`bodyDrag`）：以抓取点为原点整体平移。
     */
    private updateDragGhost(
        timeT: TimeT,
        bodyDrag = false,
        pointer?: DragPointer,
    ): void {
        const note = this.selectedNote;

        if (!note) return;

        const group = this.dragGroupStart;

        if (bodyDrag) {
            const grip = this.bodyGrip;
            if (!grip) return;

            const sub = this.gridSubdivision();
            const positionStep = this.positionGridSpan / sub;
            const rawX = pointer?.x ?? this.pointedPositionX;
            const rawBeats =
                pointer?.beats ??
                (timeT ? TC.toBeats(timeT) : grip.y);
            const dx =
                Math.round((rawX - grip.x) / positionStep) * positionStep;
            const ticks = Math.round(
                ((rawBeats - grip.y) * this.timeDivisor * sub) /
                    this.timeGridSpan,
            );
            const notes = group ? [...group.keys()] : [note];

            this.applyDragGhost(
                this.ghostMapFromMoves(this.planMove(notes, dx, ticks)),
            );

            return;
        }

        const base: DragOrigin = group?.get(note) ?? {
            positionX: note.positionX,
            startTime: note.startTime,
        };
        const deltaX = this.pointedPositionX - base.positionX;
        const anchorTime = this.selectingTail ? note.endTime : base.startTime;
        const deltaBeats = timeT
            ? TC.toBeats(timeT) - TC.toBeats(anchorTime)
            : 0;
        const shiftTime = (from: TimeT, delta: number): TimeT =>
            delta === 0 ? from : TC.vadd(from, beatsToTimeT(delta));

        const ghost = new Map<Note, NoteGhost>();

        if (this.selectingTail) {
            const entries =
                group ?? new Map<Note, DragOrigin>([[note, base]]);

            for (const [target, start] of entries) {
                const isHold = target.type === NoteType.hold;

                if (isHold) {
                    // 拖尾只动尾：头、X 都不动
                    ghost.set(target, {
                        type: target.type,
                        time: start.startTime,
                        endTime: shiftTime(target.endTime, deltaBeats),
                        positionX: start.positionX,
                    });
                } else {
                    // 普通音符没有单独的尾，作为整体跟同一时间偏移走的只有时间
                    ghost.set(target, {
                        type: target.type,
                        time: shiftTime(start.startTime, deltaBeats),
                        positionX: start.positionX,
                    });
                }
            }
        } else {
            const entries =
                group ?? new Map<Note, DragOrigin>([[note, base]]);

            for (const [target, start] of entries) {
                const isHold = target.type === NoteType.hold;
                const startTime = shiftTime(start.startTime, deltaBeats);

                // 拖头只动头：无论单选还是多选，Hold 的尾都保持不动
                ghost.set(target, {
                    type: target.type,
                    time: startTime,
                    ...(isHold ? { endTime: target.endTime } : {}),
                    positionX: start.positionX + deltaX,
                });
            }
        }

        this.applyDragGhost(ghost);
    }

    /**
     * 松手：把 ghost 一次性落成操作。
     *
     * 普通拖动和中段拖动共用同一条提交路径。
     */
    private commitDrag(): void {
        const ghost = this.dragGhost;

        this.dragGhost = null;
        this.dragGroupStart = null;
        this.bodyGrip = null;

        if (!ghost || ghost.size === 0) return;

        const entries = [...ghost].sort(
            (a, b) => TC.toBeats(b[1].time) - TC.toBeats(a[1].time),
        );
        const operations: O.Operation[] = [];
        const timeMoves: { note: Note; startTime: TimeT; endTime?: TimeT }[] =
            [];

        for (const [note, target] of entries) {
            if (target.positionX !== note.positionX) {
                operations.push(
                    new O.NotePropChangeOperation(
                        note,
                        "positionX",
                        target.positionX,
                    ),
                );
            }

            timeMoves.push({
                note,
                startTime: target.time,
                ...(note.type === NoteType.hold
                    ? { endTime: target.endTime ?? note.endTime }
                    : {}),
            });
        }

        this.submitMoves(operations, timeMoves);
    }

    // 普通拖动、中段平移和键盘微调共用同一个原子操作，撤销时一起还原。
    private submitMoves(
        operations: O.Operation[],
        timeMoves: readonly { note: Note; startTime: TimeT; endTime?: TimeT }[],
    ): void {
        if (timeMoves.length > 0) {
            // 头尾一起原子移动：批量拖动时不会因为先移头导致 end < start 被判无效
            operations.push(new O.MultiNoteTimeMoveOperation(timeMoves));
        }

        if (operations.length > 0) {
            this.operationList.tryDo(
                () => new O.ComplexOperation(...operations),
            );
        }
    }

    //#region 边缘自动滚动
    /**
     * 指针停在上 / 下边缘 1/6 内就持续滚视野（时间方向）。
     *
     * 只做时间：横向范围由 `positionSpan` 定，值域是固定的，没有"滚出去"的
     * 概念。越靠边滚得越快（`strength` 线性到 1）。
     */
    /** 是否正在拖元素（边缘滚动只在这时生效） */
    private isDraggingElement(): boolean {
        return (
            this.state === NotesEditorState.selecting ||
            this.state === NotesEditorState.placingHold
        );
    }



    private updateEdgeScroll(event: PointerEvent): void {
        if (!this.edgeScrollEnabled || this.pan || !this.isDraggingElement()) {
            this.stopEdgeScroll();

            return;
        }

        const point = this.pointerInBitmap(event);
        const [, top, , height] = this.clippingRect;
        const localY = point.y - top;
        const zone = height / 6;

        if (!Number.isFinite(localY) || zone <= 0) {
            this.stopEdgeScroll();

            return;
        }

        const [left, , width] = this.clippingRect;
        const localX = point.x - left;
        const zoneX = width / 6;

        let dx = 0;
        let dy = 0;

        // 纵向：贴近顶部 = 时间更晚的方向
        if (localY < zone) {
            dy = 1 - Math.max(0, localY) / zone;
        } else if (localY > height - zone) {
            dy = -(1 - (height - localY) / zone);
        }

        /*
         * 横向：值域是可以滚的（`positionBasis` / `zoomAnchor.x`）。
         *
         * 方向要按 `matrix` 的符号来：`x = basis + value * ratio`，所以
         * **basis 变大 = 内容右移 = 视野左移**。拖到左边缘要看到更小的值，
         * 也就是让 basis 变大 —— 和纵向（`y = -(t * ratio)`）正好相反。
         */
        if (Number.isFinite(localX) && zoneX > 0) {
            if (localX < zoneX) {
                dx = 1 - Math.max(0, localX) / zoneX;
            } else if (localX > width - zoneX) {
                dx = -(1 - (width - localX) / zoneX);
            }
        }

        this.edgeScrollX = Math.max(-1, Math.min(1, dx));
        this.edgeScrollY = Math.max(-1, Math.min(1, dy));

        if (this.edgeScrollX === 0 && this.edgeScrollY === 0) {
            this.stopEdgeScroll();
        } else {
            this.startEdgeScroll();
        }
    }

    /**
     * 平移视野。
     *
     * **放大时必须连 `zoomAnchor` 一起移** —— 那时候网格的遍历范围是以
     * `zoomAnchor` 为中心算的，只改 `lastBeats` 的话视野不动、吸附表也不动，
     * 指针越界后永远吸到表尾（表现为"抖着滚不出去"）。
     */
    private scrollView(dx: number, dy: number): void {
        this.lastBeats += dy;

        if (this.magnifier.zooming && this.zoomAnchor) {
            this.zoomAnchor = {
                x: this.zoomAnchor.x + dx,
                y: this.zoomAnchor.y + dy,
            };

            return;
        }

        this.positionBasis += dx;
    }

    private startEdgeScroll(): void {
        if (this.edgeScrollRaf) return;
        if (typeof requestAnimationFrame !== "function") return;

        this.edgeScrollLast = 0;
        this.edgeScrollRaf = requestAnimationFrame((now) =>
            this.tickEdgeScroll(now),
        );
    }

    private tickEdgeScroll(now: number): void {
        if ((!this.edgeScrollX && !this.edgeScrollY) || !this.canvasPoint) {
            this.edgeScrollRaf = 0;

            return;
        }

        const seconds = Math.min(
            64,
            now - (this.edgeScrollLast || now),
        ) / 1000;

        this.edgeScrollLast = now;

        // 上限：每秒滚一屏（越靠边越接近这个值）
        const dx = this.edgeScrollX * this.positionSpan * seconds;
        const dy = this.edgeScrollY * this.timeSpan * seconds;

        /*
         * 纵向**直接推播放位置**（`scrollTimeBy` 派发 `timescroll`，页面去 seek）。
         *
         * 只改本地 `lastBeats` 不行：`player.drawn` 每帧都会拿
         * `renderingBeats` 调 `draw(beats)`，本地改的值立刻被拽回去 ——
         * 就是"滚出去一点又被拉回来"。
         *
         * 横向没有音频概念，仍然是本地平移 `positionBasis`。
         */
        if (dy !== 0) this.scrollTimeBy(dy);

        if (dx !== 0) this.scrollView(dx, 0);

        /*
         * **先重绘再吸附**：吸附表是在 `draw()` 里按当前视野重建的，顺序
         * 反过来的话会用上一帧的表，指针被吸回原处。
         */
        this.draw();
        this.applyDragAt(this.canvasPoint);

        this.edgeScrollRaf = requestAnimationFrame((next) =>
            this.tickEdgeScroll(next),
        );
    }

    private stopEdgeScroll(): void {
        this.edgeScrollX = 0;
        this.edgeScrollY = 0;

        if (this.edgeScrollRaf && typeof cancelAnimationFrame === "function") {
            cancelAnimationFrame(this.edgeScrollRaf);
        }

        this.edgeScrollRaf = 0;
    }
    //#endregion
    /** 左上角的模式按钮（select / selectScope / edit） */
    /**
     * 左上角的按钮条（模式 + 音符类型）。
     *
     * 尺寸对齐事件总览的层级按钮：40×40；边距比默认的 8px 再大一点，
     * 免得贴着画布上沿、被上面那层工具栏挡住。
     */
    readonly buttons = new ButtonManager("screen", {
        kind: "toolbar",
        size: 40,
        margin: 14,
        gap: 6
    });

    /** 第二排：判定线切换（‹ #id ›）+ 轴向锁定 + 复制 / 粘贴 */
    readonly navButtons = new ButtonManager("screen", {
        kind: "toolbar",
        size: 40,
        margin: 14,
        y: 14 + 40 + 6,
        gap: 6
    });

    /** 第三排：三种框选模式（替换 / 并集 / 补集） */
    readonly scopeButtons = new ButtonManager("screen", {
        kind: "toolbar",
        size: 40,
        margin: 14,
        y: 14 + (40 + 6) * 2,
        gap: 6
    });

    /**
     * 「批量编辑」：**一格高、两格宽**，紧挨着框选模式那一排的右边。
     *
     * 框选组是 3 个 40px + 2 个 6px 间隙（从 x=14 起），所以这里从 152 开始；
     * 宽度是 `2 * 40 + 6 = 86`（两格 + 中间那道缝）。
     *
     * 只在框选到东西时出现，点击派发 `multiedit`，由页面决定开哪个面板。
     */
    readonly multiButtons = new ButtonManager("screen", {
        kind: "row",
        x: 152,
        y: 14 + (40 + 6) * 2,
        cell: 86,
        height: 40
    });

    /**
     * 垃圾桶：**一格宽**，紧挨「批量编辑」右边（`152 + 86 + 6 = 244`）。
     *
     * 只在一批元素被选中时出现，点一下删掉它们。
     */
    readonly trashButtons = new ButtonManager("screen", {
        kind: "row",
        x: 244,
        y: 14 + (40 + 6) * 2,
        cell: 40,
        height: 40
    });

    /**
     * 放大镜档位：**纵向**一列，贴右上角。
     *
     * 之前塞在第二排末尾，横向排成一长条，档位一多就横穿整个画布；
     * 纵向排也更符合"逐级放大"的语义。
     */
    readonly zoomButtons = new ButtonManager("screen", {
        kind: "column",
        x: 0,
        y: 14,
        size: 40,
        step: 46
    });

    /** 右侧 HN/NNList 列表按钮（`*` + 各列表 key） */
    readonly listButtons = new ButtonManager("screen", {
        kind: "column",
        x: 0,
        y: 0,
        size: 40,
        step: 44,
        width: 64,
        height: 40
    });

    private setTargetNNList(list: NNList | null): void {
        if (this.targetNNList === list) return;

        this.clearBodyDragState();
        this.targetNNList = list;
        this.draw(this.lastBeats);
    }

    private listButton(
        id: string,
        label: string,
        active: boolean,
        onClick: () => void,
    ): CanvasButton {
        return {
            id,
            label,
            active,
            onClick,
            paint: (context, x, y, _size, color) => {
                const maxWidth = 64 - 10;
                let fontSize = 18;

                context.save();
                context.fillStyle = color;
                context.textAlign = "center";
                context.textBaseline = "middle";

                // 文字长就按 measureText 逐级缩小字号，避免被按钮裁掉
                do {
                    context.font = `${fontSize}px Phigros, sans-serif`;

                    if (context.measureText(label).width <= maxWidth) break;
                    fontSize -= 1;
                } while (fontSize > 8);

                context.fillText(label, x, y);
                context.restore();
            },
        };
    }

    private listButtonList(): CanvasButton[] {
        const line = this.target;

        if (!line) return [];

        const buttons: CanvasButton[] = [
            this.listButton("list-all", "*", !this.targetNNList, () =>
                this.setTargetNNList(null),
            ),
        ];

        for (const [key, list] of line.nnLists) {
            buttons.push(
                this.listButton(
                    `list-nn:${key}`,
                    key,
                    this.targetNNList === list,
                    () => this.setTargetNNList(list),
                ),
            );
        }

        for (const [key, list] of line.hnLists) {
            buttons.push(
                this.listButton(
                    `list-hn:${key}`,
                    key,
                    this.targetNNList === list,
                    () => this.setTargetNNList(list),
                ),
            );
        }

        return buttons;
    }

    /** 切到上一条 / 下一条判定线，并通知页面（它才是 `selectedLineId` 的拥有者） */
    private stepLine(delta: number): void {
        const chart = this.operationList?.chart;

        if (!chart) return;

        const lines = [...chart.judgeLines].sort((a, b) => a.id - b.id);
        const index = lines.findIndex((line) => line === this.target);

        if (index < 0) return;

        const next = lines[(index + delta + lines.length) % lines.length];

        if (!next || next === this.target) return;

        this.target = next;
        this.dispatchEvent(
            Object.assign(new Event("targetchange"), { judgeLine: next }),
        );
        this.draw(this.lastBeats);
    }

    /** 轴向锁定：时间 ↔ 横轴 */
    private togglePanAxis(): void {
        // 时间 → 横向 → 自由 → 时间
        this.panAxis =
            this.panAxis === "time"
                ? "x"
                : this.panAxis === "x"
                  ? "free"
                  : "time";

        this.draw(this.lastBeats);
    }

    /** 档位切换的 0.4s 动画：逐帧重绘直到插值结束 */
    private animateZoom(): void {
        if (!this.magnifier.animatingNow) return;
        if (typeof requestAnimationFrame !== "function") return;

        requestAnimationFrame(() => {
            if (!this.magnifier.animatingNow) return;

            this.draw(this.lastBeats);
            this.animateZoom();
        });
    }

    /**
     * 桌面端 D / A：放大 / 缩小一级。
     *
     * 没有"按住"这个概念，所以先拿当前选中的音符当中心；一个都没选就不动。
     */
    private stepZoom(delta: number): void {
        if (!this.magnifier.anchor && this.selectedNote) {
            this.focusMagnifier();
        }

        if (!this.magnifier.anchor) return;

        this.magnifier.step(delta);
        this.animateZoom();
        this.draw(this.lastBeats);
    }

    /** 按住音符 → 定住放大镜中心；没有选中就收起 */
    private focusMagnifier(): void {
        const note = this.selectedNote;

        if (!note) {
            this.zoomAnchor = null;
            this.zoomPointer = null;
            this.magnifier.reset();

            return;
        }

        const anchor = this.bodyGrip ?? {
            x: note.positionX,
            y: TC.toBeats(note.startTime),
        };

        // 主视图中心 / 缩放中心都锁在这里；拖动时只有 `magnifier.anchor` 跟手
        this.zoomAnchor = anchor;
        this.zoomPointer = this.canvasPoint
            ? { x: this.canvasPoint.x, y: this.canvasPoint.y }
            : null;

        this.magnifier.focus(
            anchor,
            // 手指位置决定局部视图放哪一角（别被挡住）
            this.canvasPoint
        );
    }

    /** 第二排按钮表 */
    /**
     * 第二排：换线 / 轴向锁定 / 批量编辑。
     *
     * **一排最多 8 个按钮** —— 40px 方块 + 6px 间隙 ×8 = 362px，两侧各 14px
     * 边距，390px 宽的窄屏刚好塞满；再加就会挤出左边缘。
     */
    private navButtonList(): CanvasButton[] {
        return [
            {
                id: "prev-line",
                icon: "previousLine" as const,
                onClick: () => this.stepLine(-1),
            },
            {
                id: "current-line",
                label: `#${this.target?.id ?? "-"}`,
                onClick: () => undefined,
            },
            {
                id: "next-line",
                icon: "nextLine" as const,
                onClick: () => this.stepLine(1),
            },
            {
                // 用图标直接表示"现在能往哪边拖"：
                // 上下箭头 = 滑时间 / 左右箭头 = 滑横轴 / 四向箭头 = 按手势判
                id: "axis-lock",
                icon:
                    this.panAxis === "x"
                        ? ("axisX" as const)
                        : this.panAxis === "free"
                          ? ("axisFree" as const)
                          : ("axisTime" as const),
                onClick: () => this.togglePanAxis(),
            },
            // 复制 / 粘贴
            {
                id: "copy",
                icon: "copy" as const,
                disabled: this.notesSelection.size === 0,
                onClick: () => {
                    this.copy();
                    this.draw(this.lastBeats);
                },
            },
            {
                id: "paste",
                icon: "paste" as const,
                disabled: (this.clipboard?.size ?? 0) === 0,
                /*
                 * 两种用法：
                 *   · 点一下 → 进入"待粘贴"，再在画布上点目标位置（松手才粘）
                 *   · 按住拖到画布上 → 松手就在那里粘（和拖音符类型按钮一致）
                 */
                onPress: () => {
                    this.pendingPaste = true;
                    this.dragPasteMode = true;
                },
                onRelease: (inside: boolean) => {
                    const dragging = this.dragPasteMode;

                    this.dragPasteMode = false;

                    if (inside) {
                        // 松手还在按钮上 = 普通点击，留着 pendingPaste 等下一次点画布
                        this.draw(this.lastBeats);

                        return;
                    }

                    if (dragging && this.pasteGhosts.length > 0 && this.pointerInsideCanvas) {
                        this.commitPreview();
                    } else {
                        // 拖出去但没落在画布上（比如滑到播放器上）：取消
                        this.pendingPaste = false;
                        this.pastingFromClipboard = false;
                        this.pasteGhosts = [];
                        this.preview = null;
                    }

                    this.draw(this.lastBeats);
                },
            },
            {
                // 详细信息：交给页面弹底部面板（编辑器自己不做 UI）
                id: "inspect",
                icon: "info" as const,
                disabled: !this.selectedNote,
                onClick: () => {
                    this.dispatchEvent(new Event("inspect"));
                },
            },
        ];
    }

    /**
     * 放大镜的排形按钮。
     *
     * 只在按住元素（`anchor` 有值）时出现；当前档位是 N，就列出 2x…N×2 的
     * 下一档，和 TODO 里"2x 上方多出一个 4x"一致。
     */
    private magnifierButtons(): CanvasButton[] {
        if (!this.magnifier.anchor) return [];

        const buttons: CanvasButton[] = [];

        for (let level = 1; level <= this.magnifier.levelIndex + 1; level += 1) {
            if (level >= ZOOM_LEVELS.length) break;

            buttons.push({
                id: `zoom-${ZOOM_LEVELS[level]}x`,
                label: `${ZOOM_LEVELS[level]}x`,
                active: this.magnifier.levelIndex === level,
                onClick: () => {
                    this.magnifier.setIndex(level);
                    this.animateZoom();
                    this.draw(this.lastBeats);
                },
            });
        }

        return buttons;
    }

    /** 第三排：三种范围选择方式（点一下就进 selectScope） */
    /** 垃圾桶按钮：有框选才给 */
    private trashButtonList(): CanvasButton[] {
        if (this.notesSelection.size === 0) return [];

        return [
            {
                id: "trash",
                icon: "trash",
                onClick: () => this.deleteSelected(),
            },
        ];
    }

    /** 删掉当前框选的音符（一条 `MultiNoteDeleteOperation`，可整体撤销） */
    private deleteSelected(): void {
        if (this.notesSelection.size === 0) return;

        this.operationList.do(
            new O.MultiNoteDeleteOperation(this.notesSelection),
        );

        this.notesSelection.clear();
        this.dispatchEvent(new KPANoteScopselectedEvent(this.notesSelection));
        this.draw(this.lastBeats);
    }

    /** 「批量编辑」按钮：框选到东西才给（否则 `draw` / 命中都跳过） */
    private multiButtonList(): CanvasButton[] {
        if (this.notesSelection.size === 0) return [];

        const count = this.notesSelection.size;

        return [
            {
                id: "multi-edit",
                icon: "multiEdit",
                // 两格宽：左边图标、右边数量
                paint: (context, x, y, _size, color) =>
                    drawIconWithCount(
                        context,
                        "multiEdit",
                        x,
                        y,
                        color,
                        count,
                    ),
                onClick: () =>
                    this.dispatchEvent(new KPAEvent("multiedit")),
            },
        ];
    }

    private scopeButtonList(): CanvasButton[] {
        return (
            [
                ["scope-replace", SelectState.replace, "scopeReplace"],
                ["scope-add", SelectState.extend, "scopeAdd"],
                ["scope-sub", SelectState.exclude, "scopeSub"],
            ] as const
        ).map(([id, state, icon]) => ({
            id,
            icon,
            active:
                this.state === NotesEditorState.selectScope &&
                this.selectState === state,
            onClick: () => this.setSelectState(state),
        }));
    }

    /** 切范围选择的合并方式，并进入 selectScope 模式 */
    private setSelectState(state: SelectState): void {
        this.lastSelectState = state;
        this.selectState = state;
        this.state = NotesEditorState.selectScope;
        this.draw(this.lastBeats);
    }

    /** 把当前模式映射成按钮表（监听器挂在按钮上，管理器不认业务） */
    /**
     * 第一排：指针 / 框选 / 音符类型。
     *
     * **一排最多 8 个按钮** —— 40px 方块 + 6px 间隙 ×8 = 362px，两侧各 14px
     * 边距，390px 宽的窄屏刚好塞满；再加就会挤出左边缘。
     */
    private toolbarButtons(): CanvasButton[] {
        const state = this.state;
        const selecting = state === NotesEditorState.selecting;
        const scoping =
            state === NotesEditorState.selectScope ||
            state === NotesEditorState.selectingScope;

        return [
            {
                id: "select",
                icon: selecting ? ("selecting" as const) : ("select" as const),
                active: state === NotesEditorState.select || selecting,
                onClick: () => this.setMode("select"),
            },
            {
                id: "scope",
                icon:
                    state === NotesEditorState.selectingScope
                        ? ("selectingScope" as const)
                        : ("selectScope" as const),
                active: scoping,
                onClick: () => this.setMode("scope"),
            },
            {
                id: "edit",
                icon: "edit" as const,
                active: state === NotesEditorState.edit,
                onClick: () => this.setMode("edit"),
            },
            // 四种音符：按下 = 进 edit 模式 + 把待放音符设成这个类型
            ...(
                [
                    ["tap", NoteType.tap, "TAP"],
                    ["drag", NoteType.drag, "DRG"],
                    ["flick", NoteType.flick, "FLK"],
                    ["hold", NoteType.hold, "HLD"],
                ] as const
            ).map(([id, type, label]) => ({
                id: `type-${id}`,
                label,
                active: state === NotesEditorState.edit && this.noteType === type,
                // 按下就切到 edit + 记下"可能要拖出去放"
                onPress: () => {
                    const previous = this.state;

                    this.noteType = type;
                    this.dragPlaceType = type;
                    this.setMode("edit");
                    // 记住进来之前是什么模式：放完要回到它（而不是一直停在 edit）
                    this.modeBeforeEdit =
                        previous === NotesEditorState.edit ? null : previous;
                },
                onRelease: (inside: boolean) => {
                    const placing = this.dragPlaceType;

                    this.dragPlaceType = null;

                    // 松手还在按钮上 = 普通点击（只切类型，预览丢掉）；
                    // 滑到画布上才真正落子
                    if (inside || placing === null) {
                        this.preview = null;
                        this.draw(this.lastBeats);

                        return;
                    }

                    this.commitPreview();
                },
            })),
        ];
    }

    /** 按钮画在**屏幕坐标**上：编辑器内部有相机变换，这里要临时复位 */
    private drawToolbar(): void {
        if (!this.context) return;

        this.context.save();
        this.setScreenTransform();
        this.buttons.draw(this.context, this.toolbarButtons());
        this.navButtons.draw(this.context, this.navButtonList());
        this.scopeButtons.draw(this.context, this.scopeButtonList());

        // 「批量编辑」/ 垃圾桶：只有框选到东西才出现
        if (this.notesSelection.size > 0) {
            this.multiButtons.draw(this.context, this.multiButtonList());
            this.trashButtons.draw(this.context, this.trashButtonList());
        }

        // 档位按钮贴右边缘：x 依赖画布宽度，每帧重算
        /*
         * 右侧两列：HN/NNList 列表贴右边（外边距 14px，和事件侧边按钮一致），
         * 放大镜列移到列表左侧，两列之间留 6px。
         */
        const listX = Math.max(14, this.logicalWidth - 64 - 14);
        const zoomX = Math.max(14, listX - 6 - 40);

        const zoomButtons = this.magnifierButtons();
        const [, , logicalWidth, logicalHeight] = this.clippingRect;
        const [, insetTop] = insetRect(
            logicalWidth,
            logicalHeight,
            this.padding,
            this.magnifier.pointer,
        );
        const zoomStep = 44;
        const zoomCount = zoomButtons.length;
        const zoomHeight = zoomCount > 0 ? (zoomCount - 1) * zoomStep + 40 : 0;

        this.zoomButtons.setLayout({
            kind: "column",
            x: zoomX,
            y: Math.max(14, insetTop - 8 - zoomHeight),
            size: 40,
            step: zoomStep
        });
        this.zoomButtons.draw(this.context, zoomButtons);

        this.listButtons.setLayout({
            kind: "column",
            x: listX,
            y: 14 + (40 + 6) * 3,
            size: 40,
            step: 44,
            width: 64,
            height: 40,
        });
        this.listButtons.draw(
            this.context,
            this.listButtonList(),
            LIST_BUTTON_PALETTE,
        );

        this.context.restore();
    }

    /**
     * 事件坐标 -> **位图像素**坐标。
     *
     * 按钮是 setTransform(1,0,0,1,0,0) 之后画的，也就是位图像素空间；
     * 而 `downHandler` 里的 `canvasCoord` 是模型坐标（过了相机矩阵），
     * 两者不是一回事 —— 之前拿模型坐标去判命中，永远打不中。
     */
    private pointerInBitmap(event: PointerEvent): { x: number; y: number } {
        const rect = this.canvas.getBoundingClientRect();
        const scaleX = rect.width ? this.logicalWidth / rect.width : 1;
        const scaleY = rect.height ? this.logicalHeight / rect.height : 1;

        return {
            x: (event.clientX - rect.left) * scaleX,
            y: (event.clientY - rect.top) * scaleY,
        };
    }

    /**
     * 切到基础模式。
     *
     * 一律落在 select / selectScope / edit 上 —— 不能停在 selecting /
     * selectingScope（那是"已选中"的中间态，没有选中物时是非法的）。
     */
    private setMode(mode: "select" | "scope" | "edit"): void {
        // 手动切模式就不再有"放完回原模式"这回事（类型按钮会在 setMode 之后另行设置）
        this.modeBeforeEdit = null;

        this.state =
            mode === "edit"
                ? NotesEditorState.edit
                : mode === "scope"
                  ? NotesEditorState.selectScope
                  : NotesEditorState.select;

        // 进范围选择必须带上合并方式，否则松手时不会选中任何东西
        if (mode === "scope") this.selectState = this.lastSelectState;

        this.draw();
    }

    /** 点到了按钮就吃掉这次事件 */
    private handleToolbarDown(x: number, y: number): boolean {
        const hit =
            this.buttons.press(x, y) !== null ||
            this.navButtons.press(x, y) !== null ||
            this.scopeButtons.press(x, y) !== null ||
            this.zoomButtons.press(x, y) !== null ||
            this.listButtons.press(x, y) !== null ||
            (this.notesSelection.size > 0 &&
                (this.multiButtons.press(x, y) !== null ||
                    this.trashButtons.press(x, y) !== null));

        this.toolbarPressed = hit;

        return hit;
    }

    /**
     * 滚轮 = **滑动时间**（不是缩放）。
     *
     * 一格大约走可视范围的 1/10，和桌面端"滚轮 seek 时间"的语义一致。
     * 之所以放在编辑器里：滑动方向要受轴向锁定约束，而且不该和播放器的滚轮打架。
     */
    wheelHandler(event: WheelEvent): boolean {
        // ctrl + 滚轮是页面在切判定线，别抢
        if (event.ctrlKey) return false;

        event.preventDefault();
        // 桌面端的 `#inner` 上还挂着播放器的滚轮（seek），不拦住的话会跳两次进度
        event.stopPropagation();

        // 锁定的是"时间轴"时，滚轮不滑时间（改由轴向锁定按钮切到横轴）
        if (this.panAxis === "x") return true;

        // 桌面端有个全局设置 `useRpeWheel`（滚轮方向反过来），由页面透传进来
        const sign = this.wheelReversed ? -1 : 1;
        const deltaBeats = (event.deltaY / 100) * (this.timeSpan / 10) * sign;

        this.scrollTimeBy(deltaBeats);

        return true;
    }

    /**
     * 把视图时间往前/后推一段（负数 = 往前）。
     *
     * 播放器在放的时候它自己会覆盖 `lastBeats`，所以真正生效要靠页面接
     * `timescroll` 事件去 seek；编辑器自己只负责在暂停时立刻反映出来。
     */
    scrollTimeBy(deltaBeats: number): void {
        this.lastBeats = (this.lastBeats ?? 0) + deltaBeats;

        this.dispatchEvent(
            Object.assign(new Event("timescroll"), { deltaBeats }),
        );

        this.draw(this.lastBeats);
    }

    /**
     * 在给定时间/横坐标建一个音符并挂到目标判定线上。
     *
     * 从 `downHandler` 的 edit 分支抽出来的 —— 现在两条路都用它：
     *   · 在画布上点一下（edit 模式）；
     *   · 按住音符类型按钮拖到画布上松手（拖出即放）。
     */
    private createNote(
        type: NoteType,
        startTime: TimeT | undefined,
        positionX: number | undefined,
        proposedEndTime?: TimeT,
    ): Note | null {
        if (!startTime || positionX === undefined) return null;

        const isHold = type === NoteType.hold;
        const selectedList = this.targetNNList;
        const selectedCompatible =
            !!selectedList &&
            (selectedList instanceof HNList) === isHold;

        const endTime: TimeT = isHold
            ? proposedEndTime && TC.gt(proposedEndTime, startTime)
                ? ([...proposedEndTime] as TimeT)
                : this.defaultHoldEnd(startTime)
            : ([...startTime] as TimeT);

        const createOptions: NoteDataKPA = {
            ...this.defaultNoteConfig,
            endTime,
            startTime,
            positionX,
            above: this.noteAbove ? 1 : 0,
            speed: selectedCompatible
                ? selectedList.speed
                : this.defaultNoteConfig.speed,
            ...(selectedCompatible
                ? { absoluteYOffset: selectedList.medianYOffset }
                : {}),
            type,
        } as NoteDataKPA;

        // 这里只能用 visibleBeats 创建，因此不需要 tc
        const note = Note.fromKPAJSON(
            createOptions,
            this.operationList.chart,
            "",
        );

        this.operationList.tryDo(
            () =>
                new O.NoteAddOperation(
                    note,
                    selectedCompatible
                        ? selectedList.getNodeOf(note.startTime)
                        : this.target.getNode(note, true),
                ),
        );

        return note;
    }

    private selectNote(note: Note): void {
        this.clearBodyDragState();
        this.selectedNote = note;
        this.selectingTail = note.type === NoteType.hold;
        this.dispatchEvent(new KPANoteSelectedEvent(note));
    }

    /**
     * 放置预览：**对象还不存在**，只在画布上画一个半透明的样子跟着指针。
     *
     * 两条路都走它：
     *   · 编辑模式在画布上按下（拖到合适位置再松手）；
     *   · 按住音符类型按钮拖出（拖到画布上松手）。
     * 松手时才 `commitPreview()` 真正 `createNote()`。
     */
    private preview: PreviewGhost | null = null;

    /** 开始预览（拿不到指针时间就算了） */
    private beginPreview(type: NoteType): void {
        if (!this.pointedTime || this.pointedPositionX === undefined) return;

        this.pointerInsideCanvas = true;
        const startTime = [...this.pointedTime] as TimeT;

        this.preview = {
            type,
            time: startTime,
            ...(type === NoteType.hold
                ? { endTime: this.defaultHoldEnd(startTime) }
                : {}),
            positionX: this.pointedPositionX,
        };
        this.draw(this.lastBeats);
    }

    /** 开始“按下放头、松开放尾”的 Hold 预览（头固定在按下处） */
    private beginHoldDragPreview(): void {
        if (!this.pointedTime || this.pointedPositionX === undefined) return;

        this.pointerInsideCanvas = true;
        const startTime = [...this.pointedTime] as TimeT;

        this.preview = {
            type: NoteType.hold,
            time: startTime,
            endTime: startTime,
            positionX: this.pointedPositionX,
            holdFollow: true,
        };
        this.draw(this.lastBeats);
    }

    private defaultHoldEnd(start: TimeT): TimeT {
        return TC.vadd(start, [1, 0, 1]);
    }

    /** 取消当前 Hold 放置（Esc） */
    private cancelHoldPlacement(): void {
        this.preview = null;
        this.rpeHoldActive = false;
        this.dragPlaceType = null;
        this.pastingFromClipboard = false;
        this.pasteGhosts = [];
        this.modeBeforeEdit = null;
        this.state = NotesEditorState.select;
        this.draw(this.lastBeats);
    }

    /** 这次预览是为了粘贴（松手时走 paste，而不是新建一个） */
    private pastingFromClipboard = false;

    /** 按住"粘贴"按钮拖出来放的（松手在画布上就粘） */
    private dragPasteMode = false;

    /**
     * 粘贴预览：剪贴板里**每一个**音符的落点。
     *
     * 只画第一个是不够的 —— 复制一串音符时，用户需要看到整串的排列。
     * `paste()` 的对齐规则是"最早的那个对齐到指针时间、各自 X 不变"，
     * 这里照抄同一套（`clone(offset)` 只改时间）。
     */
    private pasteGhosts: NoteGhost[] = [];

    /**
     * 曲线填充的预览落点。
     *
     * 和 `pasteGhosts` 同形状，由「功能」面板通过 `setCurveFillPreview()` 写进来。
     * 不复用 `pasteGhosts` 是因为两者可能同时存在（用户开着面板又按了粘贴），
     * 分开存、粘贴优先 —— 粘贴是正在进行的即时交互，不该被面板预览盖掉。
     */
    curveFillGhosts: NoteGhost[] = [];

    /**
     * 设置曲线填充的 ghost 预览，并重画一帧。
     *
     * 时间用拍直接构造 `TimeT`（`[beat, 0, 1]` 即整拍），X 已经是编辑器坐标。
     *
     * hold 必须有长度（`holdBeats`），否则 HOLD_BODY 画不出来 —— 和真正
     * 放置时 `buildCurveFill()` 用同一个长度，预览和结果才一致。
     */
    setCurveFillPreview(
        samples: { beat: number; x: number }[],
        type: NoteType,
        holdBeats = 1,
    ): void {
        this.curveFillGhosts = samples.map((sample) => ({
            type,
            time: [sample.beat, 0, 1] as TimeT,
            ...(type === NoteType.hold
                ? { endTime: [sample.beat + holdBeats, 0, 1] as TimeT }
                : {}),
            positionX: sample.x,
        }));
        this.draw(this.lastBeats);
    }

    /** 清掉曲线填充预览（切走面板 / 执行完都要清） */
    clearCurveFillPreview(): void {
        if (this.curveFillGhosts.length === 0) return;

        this.curveFillGhosts = [];
        this.draw(this.lastBeats);
    }

    /** 按当前指针位置重算所有预览落点 */
    private syncPasteGhosts(): void {
        const clipboard = this.clipboard;

        if (!clipboard || clipboard.size === 0 || !this.pointedTime) {
            this.pasteGhosts = [];

            return;
        }

        const notes = [...clipboard].sort((a: Note, b: Note) =>
            TC.gt(a.startTime, b.startTime) ? 1 : -1,
        );
        const offset = TC.sub(this.pointedTime, notes[0]!.startTime);

        this.pasteGhosts = notes.map((note) => ({
            type: note.type,
            time: TC.add(note.startTime, offset),
            // hold 要带上结束时间，预览才有那条 HOLD_BODY
            ...(note.type === NoteType.hold
                ? { endTime: TC.add(note.endTime, offset) }
                : {}),
            positionX: note.positionX,
        }));
    }

    /** 用剪贴板里第一个音符起一个预览（视觉提示，松手才真的 paste） */
    private beginPastePreview(): boolean {
        const clipboard = this.clipboard;

        if (!clipboard || clipboard.size === 0) return false;

        const first = [...clipboard][0];

        if (!first) return false;

        this.pastingFromClipboard = true;
        this.beginPreview(first.type);
        this.syncPasteGhosts();

        return true;
    }

    /** 指针移动时把预览挪过去 */
    private movePreview(): void {
        // 指针在画布上移动，说明"这次手势"还落在画布内
        this.pointerInsideCanvas = true;

        // 从按钮拖出来的：指针第一次进画布才建预览（按下那一刻还没有坐标）
        if (!this.preview) {
            if (this.pendingPaste) {
                this.beginPastePreview();

                return;
            }

            if (this.dragPlaceType) this.beginPreview(this.dragPlaceType);

            return;
        }

        if (!this.pointedTime) return;

        if (this.preview.holdFollow) {
            // 头固定，尾（endTime）跟指针；不会早于头
            const head = this.preview.time;
            const tail =
                TC.gt(this.pointedTime, head)
                    ? ([...this.pointedTime] as TimeT)
                    : head;

            this.preview = {
                ...this.preview,
                endTime: tail,
            };

            return;
        }

        const nextTime = [...this.pointedTime] as TimeT;

        this.preview = {
            ...this.preview,
            time: nextTime,
            ...(this.preview.type === NoteType.hold
                ? { endTime: this.defaultHoldEnd(nextTime) }
                : {}),
            positionX: this.pointedPositionX ?? this.preview.positionX,
        };

        // 粘贴预览要跟着指针整串走
        if (this.pastingFromClipboard) this.syncPasteGhosts();
    }

    /** 松手：真的建出来并选中 */
    private commitPreview(): void {
        const preview = this.preview;
        const wasRpeHold = this.rpeHoldActive;
        const wasPlacingHold = this.state === NotesEditorState.placingHold;

        this.preview = null;
        this.pasteGhosts = [];
        this.rpeHoldActive = false;

        if (!preview) return;

        // 滑出画布就不落子（拖出去又拖回来时 pointerInsideCanvas 会是 true）
        if (!this.pointerInsideCanvas) {
            this.draw(this.lastBeats);

            return;
        }

        // 粘贴：位置直接用当前指针，`paste()` 自己按剪贴板最早的那个对齐
        if (this.pastingFromClipboard) {
            this.pastingFromClipboard = false;
            this.pendingPaste = false;

            this.pointedTime = preview.time;
            this.pointedPositionX = preview.positionX;
            this.paste(false, false);

            this.wasEditing = true;
            this.state = NotesEditorState.edit;
            this.draw(this.lastBeats);

            return;
        }

        const note = this.createNote(
            preview.type,
            preview.time,
            preview.positionX,
            preview.endTime,
        );

        if (note) {
            this.selectNote(note);
            this.wasEditing = true;

            // 由**音符类型按钮**进入的编辑是"单发"的：放完回到原来的模式；
            // 本来就在 edit 模式里连点的，留在 edit 方便接着放。
            if (this.modeBeforeEdit !== null) {
                this.state = this.modeBeforeEdit;
                this.modeBeforeEdit = null;
            } else if (wasRpeHold || wasPlacingHold) {
                // R 键放 Hold / 待放置状态：一次放完回 select
                this.state = NotesEditorState.select;
            } else {
                this.state = NotesEditorState.edit;
            }
        }

        this.draw(this.lastBeats);
    }

    /** 画一个半透明 ghost（拖动、粘贴、曲线填充、放置预览共用） */
    private drawGhostNote(ghost: NoteGhost): void {
        const context = this.context;
        const { matrix, respack, timeRatio } = this;
        const width = this.noteWidth;
        const height = this.noteHeight;
        const start = TC.toBeats(ghost.time) - this.matrixBeats;
        const { x, y } = new Coordinate(ghost.positionX, start).mul(matrix);

        if (
            ghost.type === NoteType.hold &&
            ghost.endTime !== undefined &&
            TC.gt(ghost.endTime, ghost.time)
        ) {
            const end = TC.toBeats(ghost.endTime) - this.matrixBeats;

            context.drawImage(
                respack.HOLD_BODY,
                x - width / 2,
                -end * timeRatio,
                width,
                Math.max((end - start) * timeRatio - height / 2, 0),
            );
        }

        context.drawImage(
            respack.getNoteFromType(ghost.type),
            x - width / 2,
            y - height / 2,
            width,
            height,
        );
    }

    /**
     * 拖动预览：把 `dragGhost` 里的音符按目标位置画成半透明副本。
     *
     * 不复用 `drawNote` —— 那个会往 `selectionManager` 里注册命中区，ghost
     * 混进去会让"点到 ghost 也选中真实音符"。
     */
    private drawGhosts(): void {
        const ghost = this.dragGhost;

        if (!ghost || ghost.size === 0) return;

        this.context.save();
        this.context.globalAlpha = 0.55;

        for (const target of ghost.values()) {
            this.drawGhostNote(target);
        }

        this.context.restore();
    }

    private drawPreview(_beats: number): void {
        /*
         * 粘贴优先：那是正在进行的拖拽交互，不能被「功能」面板的静态预览盖掉。
         * 没有粘贴预览时才画曲线填充的 ghost。
         */
        const ghosts =
            this.pasteGhosts.length > 0
                ? this.pasteGhosts
                : this.curveFillGhosts;

        // 粘贴 / 曲线填充：整串一起画（只画第一个看不到排列）
        if (ghosts.length > 0) {
            this.context.save();
            this.context.globalAlpha = 0.55;

            for (const ghost of ghosts) {
                this.drawGhostNote(ghost);
            }

            this.context.restore();

            return;
        }

        const preview = this.preview;

        if (!preview) return;

        this.context.save();
        this.context.globalAlpha = 0.55;
        this.drawGhostNote(preview);
        this.context.restore();
    }

    /**
     * 用事件更新"指针指向的时间 / 横坐标"。
     *
     * `moveHandler` 里有一份相同的换算，但那段还要算 `timeT` 给拖动改时间用，
     * 拆出来会把那边搅乱 —— 这里只给"松手"用（拖出即放要按离开的位置落音符）。
     */
    private updatePointedFrom(event: PointerEvent): void {
        // 松手落在画布外（比如滑回了播放器上）就不更新，也标记为"不在画布内"，
        // 免得拿上一次的坐标在莫名其妙的地方放音符
        const point = this.pointerInBitmap(event);

        this.pointerInsideCanvas =
            point.x >= 0 &&
            point.y >= 0 &&
            point.x <= this.logicalWidth &&
            point.y <= this.logicalHeight;

        if (!this.pointerInsideCanvas) return;

        const [offsetX, offsetY] = getOffsetCoordFromEvent(event, this.canvas);
        const canvasCoord = new Coordinate(offsetX, offsetY)
            .mul(this.elementMatrixInverted)
            .mul(this.canvasMatrixInverted);

        const { x, y } = canvasCoord.mul(this.matrixInverted);

        this.pointedPositionX =
            Math.round(x / this.positionGridSpan) * this.positionGridSpan;

        const attached = computeAttach(
            this.attachableTimes,
            y + this.lastBeats,
        );

        this.pointedTime = this.timeMap.get(attached);
    }

    downHandler(event: PointerEvent) {
        const { width, height } = this.canvas;
        // console.log(width, height)
        const [offsetX, offsetY] = getOffsetCoordFromEvent(event, this.canvas);

        const canvasCoord = (this.canvasPoint = new Coordinate(offsetX, offsetY)
            .mul(this.elementMatrixInverted)
            .mul(this.canvasMatrixInverted));
        // 按钮优先于画布：命中就直接吃掉这次事件（按钮在位图像素空间）
        {
            const point = this.pointerInBitmap(event);

            if (this.handleToolbarDown(point.x, point.y)) return;
        }

        // 待粘贴：这一下只用来定位，松手才真的粘
        if (this.pendingPaste) {
            this.updatePointedFrom(event);

            if (this.beginPastePreview()) this.draw(this.lastBeats);

            return;
        }

        // 触屏没有悬停 pointermove 预热，按下时指向的还是上一次位置；
        // edit / placingHold 的预览必须用这次按下的位置开始。
        this.updatePointedFrom(event);

        const coord = canvasCoord.mul(this.matrixInverted);
        const { x, y } = coord;
        // console.log("offset:", offsetX, offsetY)
        // console.log("Coord:", x, y);
        switch (this.state) {
            case NotesEditorState.select:
            case NotesEditorState.selecting:
                const snote = this.selectionManager.click(canvasCoord);
                this.state = !snote
                    ? NotesEditorState.select
                    : NotesEditorState.selecting;
                if (snote) {
                    // 点空白不清除选择；只有真的点到音符才换拖动目标
                    this.clearBodyDragState();
                    const tar = snote.target;
                    const isTail = (this.selectingTail =
                        tar instanceof HoldTail);
                    this.selectedNote = isTail ? tar.note : tar;

                    /*
                     * 多选联动：按下的音符在框选集合里 → 整批一起拖。
                     *
                     * 记下每个音符**自己的**位置，之后所有音符加同一个偏移；
                     * 各自累加会把间距拖歪。
                     */
                    this.dragGroupStart =
                        this.notesSelection.size > 1 &&
                        this.notesSelection.has(this.selectedNote)
                            ? new Map(
                                  [...this.notesSelection].map((note) => [
                                      note,
                                      {
                                          positionX: note.positionX,
                                          startTime: note.startTime,
                                      },
                                  ]),
                              )
                            : null;

                    if (
                        !isTail &&
                        "left" in snote &&
                        this.selectedNote.type === NoteType.hold
                    ) {
                        this.wholeHold = this.selectedNote;
                        this.bodyGrip = { x, y: y + this.lastBeats };
                    }
                    // 拖动中段时以抓取点为锚，避免视野跳到头部。
                    this.focusMagnifier();
                    // 按住不动也得把局部视图画出来 —— 否则要等下一次 move 才看得见
                    this.draw(this.lastBeats);
                    this.dispatchEvent(
                        new KPANoteSelectedEvent(this.selectedNote),
                    );
                }
                // 点空白处 = 开始轴向拖动（拖什么看 panAxis）
                if (!snote) {
                    this.pan = {
                        startPixelX: this.pointerInBitmap(event).x,
                        startPixelY: this.pointerInBitmap(event).y,
                        lastY: y,
                        basis: this.positionBasis,
                    };
                }

                this.wasEditing = false;
                break;
            case NotesEditorState.edit:
                if (this.noteType === NoteType.hold) {
                    // 点 HLD 再点画布：按下放头，拖动放尾，松手提交
                    this.beginHoldDragPreview();
                } else {
                    // 按下只**起预览**：拖到合适位置松手才落子（和拖出即放同一条路）
                    this.beginPreview(this.noteType);
                }
                break;
            case NotesEditorState.placingHold:
                if (this.rpeHoldActive) {
                    // RPE 模式正在等第二次 R，鼠标点击不重开
                    break;
                }
                // drag 模式：按住 R 后鼠标按下放头，松开放尾
                this.beginHoldDragPreview();
                break;
            case NotesEditorState.selectScope:
                this.startingPoint = coord;
                this.startingCanvasPoint = canvasCoord;
                this.state = NotesEditorState.selectingScope;
                break;
        }
    }
    upHandler(event: PointerEvent) {
        // 边缘滚动只在拖动期间有效
        this.stopEdgeScroll();

        // 松手：把这次拖动一次性落成操作（拖动期间只有 ghost 预览）
        this.commitDrag();

        {
            // 先按松手的位置更新指针指向（拖出即放要落在"离开的地方"），
            // 再把事件交给按钮管理器 —— `onRelease` 是在 release 里触发的
            this.updatePointedFrom(event);

            const point = this.pointerInBitmap(event);

            this.buttons.release(point.x, point.y);
            this.navButtons.release(point.x, point.y);
            this.scopeButtons.release(point.x, point.y);
            this.zoomButtons.release(point.x, point.y);
            this.listButtons.release(point.x, point.y);
            this.multiButtons.release(point.x, point.y);
            this.trashButtons.release(point.x, point.y);
        }

        // 这次手势属于按钮（onRelease 已在上面处理过），别再走画布那套
        if (this.toolbarPressed) {
            this.toolbarPressed = false;

            return;
        }

        // RPE 模式放了头之后鼠标松手不提交，等第二次 R；拖动尾由 movePreview 负责
        if (this.preview && this.rpeHoldActive) {
            return;
        }

        // 在画布上按下起的预览：松手就在这里落子（状态由 commitPreview 决定）
        if (this.preview) {
            this.commitPreview();

            return;
        }

        // 轴向拖动结束
        this.pan = null;

        // 松手：放大镜回到 1x（选中状态保留）
        this.magnifier.reset();
        this.zoomAnchor = null;
        this.zoomPointer = null;

        const canvasCoord = getCanvasCoordFromEvent(
            event,
            this.canvas,
            this.elementMatrixInverted,
            this.canvasMatrixInverted,
        );
        const { x, y } = canvasCoord.mul(this.matrixInverted);
        switch (this.state) {
            case NotesEditorState.selecting:
                this.state = this.wasEditing
                    ? NotesEditorState.edit
                    : NotesEditorState.select;
                break;
            case NotesEditorState.selectingScope:
                const [sx, ex] = [
                    this.startingCanvasPoint.x,
                    canvasCoord.x,
                ].sort((a, b) => a - b);
                const [sy, ey] = [
                    this.startingCanvasPoint.y,
                    canvasCoord.y,
                ].sort((a, b) => a - b);
                const array = this.selectionManager.selectScope(sy, sx, ey, ex);
                // console.log("Arr", array);
                // console.log(sx, sy, ex, ey)
                const notes = array
                    .map((x) => x.target)
                    .filter((x) => x instanceof Note);
                switch (this.selectState) {
                    case SelectState.extend:
                        this.notesSelection = this.notesSelection.union(
                            new Set(notes),
                        );
                        break;
                    case SelectState.replace:
                        this.notesSelection = new Set(notes);
                        break;
                    case SelectState.exclude:
                        this.notesSelection = this.notesSelection.difference(
                            new Set(notes),
                        );
                        break;
                }
                this.notesSelection = new Set(
                    [...this.notesSelection].filter(
                        (note: Note) => !!note.parentNode,
                    ),
                );
                this.clearBodyDragState();
                // 框选完成进入“批选状态”：清掉之前的单选，方向键才会落到批选上
                this.selectedNote = null;
                this.selectingTail = false;
                if (this.notesSelection.size !== 0) {
                    this.dispatchEvent(
                        new KPANoteScopselectedEvent(this.notesSelection),
                    );
                }
                this.state = NotesEditorState.selectScope;
                break;
            case NotesEditorState.placingHold:
                if (!this.rpeHoldActive) {
                    this.state = NotesEditorState.select;
                }
        }

        // 松手后状态/选区已经变化，必须重绘一帧：
        // 否则暂停状态下拖出来的框会留在画布上，看起来像“没确定”框选。
        this.draw(this.lastBeats);
    }
    /**
     * 放大时的网格细分倍数。
     *
     * 按 2 的幂取整（1x → 1、2x~3x → 2、4x~7x → 4…）：连续倍率会让步长变成
     * 非整数，网格每帧漂一点点，看起来像在抖。
     */
    private gridSubdivision(
        zoom = this.magnifier.zooming ? this.magnifier.zoom : 1
    ): number {
        return 2 ** Math.max(0, Math.floor(Math.log2(Math.max(1, zoom))));
    }

    updateMatrix() {
        const {
            // timeSpan,
            // positionSpan,
            timeRatio,
            positionRatio,
            clippingRect,
        } = this;
        const [left, top, width, height] = clippingRect;
        // 放大镜：只临时乘倍率，不改 `timeSpan` / `positionSpan` 本身
        //（那两个是用户的视野设置，松手要还原）
        const zoom = this.magnifier.zooming ? this.magnifier.zoom : 1;
        this.positionRatio = (width * zoom) / this.positionSpan;
        this.timeRatio = (height * zoom) / this.timeSpan;
        this.setScreenTransform();
        this.context.translate(left + width / 2, top + height - this.padding);

        // 记下矩阵用的视野起点，网格会读它（保证和节点同源）
        this.matrixBeats = this.lastBeats;

        /*
         * 锚点锁在**按下那一刻**（`zoomAnchor` / `zoomPointer`），不跟随节点。
         *
         * 关键：矩阵不依赖输入（`pointedValue`），所以 `matrixInverted` 可以
         * 每帧用实时的 —— 放大动画里 `positionRatio` / `timeRatio` 每帧都在
         * 变，用实时的才不会让"手到世界的换算"错位。
         *
         * 反过来说：只要 anchor 来自输入，就必须用拖动首帧的快照来断闭环，
         * 而快照在比例变化后就是错的 —— 那正是偏差的来源。
         */
        const anchor = this.magnifier.zooming ? this.zoomAnchor : null;

        /*
         * **context 只 translate 到原点**（底部中心再抬一个 padding），
         * 缩放偏移全部进 `matrix` —— 网格和节点共用同一个换算入口。
         */
        if (anchor) {
            const pointer = this.zoomPointer ?? { x: 0, y: 0 };

            this.matrix = identity
                .translate(pointer.x, pointer.y)
                .scale(this.positionRatio, -this.timeRatio)
                .translate(-anchor.x, -(anchor.y - this.lastBeats));
        } else {
            this.matrix = identity
                .translate(this.positionBasis, 0)
                .scale(positionRatio, -timeRatio);
        }

        this.matrixInverted = this.matrix.invert();
        this.canvasMatrix = Matrix33.fromDOMMatrix(this.context.getTransform());
        this.canvasMatrixInverted = this.canvasMatrix.invert();
    }
    drawCoordination(beats: number) {
        const { context, canvas } = this;
        const viewportWidth = this.clippingRect[2];
        const viewportHeight = this.clippingRect[3];
        // console.log(canvasWidth, canvasHeight)
        const {
            positionGridSpan,
            positionRatio,
            positionSpan: positionRange,
            positionBasis,

            timeGridSpan,
            timeSpan,
            timeRatio,

            padding,
        } = this;
        const width = viewportWidth - padding * 2;
        const height = viewportHeight - padding * 2;

        /*
         * 网格一律**过 `matrix`**，和节点同一套换算 —— 不再手算
         * `value * ratio + basis`，那样放大时必然和节点错位。
         *
         * 屏幕四边（相对 context 原点）：横向 `±viewportWidth/2`；
         * 纵向因为原点在底部中心再抬一个 padding，是
         * `[-(viewportHeight - padding), padding]`。
         */
        const anchor = this.magnifier.zooming ? this.zoomAnchor : null;
        const centerBeats = anchor ? anchor.y : this.matrixBeats;

        const halfW = viewportWidth / 2;
        const screenTop = -(viewportHeight - padding);
        const screenBottom = padding;

        context.textAlign = "left";

        context.save();
        context.setTransform(1, 0, 0, 1, 0, 0);
        context.clearRect(0, 0, canvas.width, canvas.height);
        context.fillStyle = this.backgroundColor;
        context.fillRect(0, 0, canvas.width, canvas.height);
        context.restore();

        context.fillStyle = this.backgroundColor;
        context.font = `${scaleFont(30, this.logicalWidth)}px Phigros`;

        context.save();
        context.lineWidth = 5;
        context.strokeStyle = "#EEE";
        const textPosX = -halfW + 10;
        // 基线
        drawLine(context, -halfW, 0, halfW, 0);

        context.fillStyle = "#EEE6";
        context.fillText(`Kipphi Apparatus v${this.appVersion}`, textPosX, -70);
        context.fillText("by Zes-Minkey-Young", textPosX, -40);
        context.fillText("MIT Licensed", textPosX, -10);

        // 画布上的状态文字（State / Cursor / Selected …）已移到工具栏按钮里
        context.restore();

        // 绘制x坐标线
        // 放大时把网格按 2 的幂细分：不然放大后一格稀得没法对齐（TODO #8）
        const sub = this.gridSubdivision();
        const positionStep = positionGridSpan / sub;

        // 屏幕左右边缘对应的世界 x（反解一次，用来定遍历范围）
        const leftWorld = new Coordinate(-halfW, 0).mul(this.matrixInverted).x;
        const rightWorld = new Coordinate(halfW, 0).mul(this.matrixInverted).x;

        const upperEnd = Math.ceil(rightWorld / positionStep) * positionStep;
        const lowerEnd = Math.ceil(leftWorld / positionStep) * positionStep;

        context.save();
        context.strokeStyle = context.fillStyle = this.positionGridColor;
        context.lineWidth = 1;
        context.textAlign = "center";
        // 这里之前沿用标题的 30px 字号，数字会顶出画布上沿；单独用小一号
        context.font = `${scaleFont(16, this.logicalWidth)}px Phigros`;

        for (
            let value = lowerEnd;
            value < upperEnd;
            value += positionStep
        ) {
            const positionX = new Coordinate(value, 0).mul(this.matrix).x;
            const major =
                Math.abs(value / positionGridSpan - Math.round(value / positionGridSpan)) < 1e-6;

            drawLine(context, positionX, screenTop, positionX, screenBottom);

            // 数字只标在原网格上，细分线不标（位置在**顶部**，别挪到底部）
            if (major) {
                context.fillText(
                    Math.round(value) + "",
                    positionX,
                    screenTop + padding + 6,
                );
            }
        }
        context.restore();
        context.textAlign = "right";

        context.strokeStyle = this.timeGridColor;
        // 绘制时间线
        const startBeats = Math.floor(centerBeats - timeSpan / sub);
        const stopBeats = Math.ceil(centerBeats + timeSpan / sub);
        context.lineWidth = 3;
        const attachableTimes = [];
        const map = new Map<number, TimeT>();
        const timeDivisor = this.timeDivisor;

        for (let time = startBeats; time < stopBeats; time += timeGridSpan) {
            const positionY = new Coordinate(0, time - this.matrixBeats).mul(
                this.matrix,
            ).y;

            drawLine(context, -halfW, positionY, halfW, positionY);
            context.save();
            context.fillStyle = this.timeGridColor;
            context.fillText(time + "", halfW - padding, positionY - 4);

            attachableTimes.push(time);
            map.set(time, [time, 0, timeDivisor]);

            context.lineWidth = 1;

            /*
             * 小刻度按放大倍数细分：`minorDivisor = timeDivisor * sub`。
             *
             * 细分出来的线**同样参与吸附** —— 放大后画出密线却吸不上，
             * 等于白画（用户要的是"线在哪儿就能落在哪儿"）。
             * `TimeT` 的分母跟着变大（4 → 8 → 16），是合法值。
             */
            const minorDivisor = timeDivisor * sub;

            for (let i = 1; i < minorDivisor; i++) {
                const minorBeats =
                    time + (i / minorDivisor) * timeGridSpan;
                const minorY = new Coordinate(
                    0,
                    minorBeats - this.matrixBeats,
                ).mul(this.matrix).y;

                map.set(minorBeats, [time, i, minorDivisor]);
                attachableTimes.push(minorBeats);

                drawLine(context, -halfW, minorY, halfW, minorY);
            }
            context.restore();
        }
        this.attachableTimes = attachableTimes;
        this.timeMap = map;

        if (this.showsNNNListAttachable) {
            const nnnList = this.operationList.chart.nnnList;
            this.lookList(nnnList, startBeats, stopBeats, this.matrixBeats);
        }
        //*/
    }
    lookList(
        nnnList: NNNList | NNList,
        startBeats: number,
        stopBeats: number,
        beats: number,
    ) {
        const startNode = nnnList.getNodeAt(startBeats);
        const endNode = nnnList.getNodeAt(stopBeats);
        const { attachableTimes, timeMap, context } = this;
        const halfW = this.clippingRect[2] / 2;
        context.save();
        context.setLineDash([10, 10]);
        context.lineWidth = 2;
        context.strokeStyle = "#5DF";
        for (
            let node: NNNOrTail | NNOrTail = startNode;
            node !== endNode;
            node = node.next
        ) {
            const time: TimeT = (node as NoteNode | NNNode).startTime;
            const nodeBeats = TC.toBeats(time);
            // 同样过 `matrix`，放大时才和别的网格线对齐
            const posY = new Coordinate(0, nodeBeats - this.matrixBeats).mul(
                this.matrix,
            ).y;

            drawLine(context, -halfW, posY, halfW, posY);
            if (
                node instanceof NNNode &&
                node.noteNodes.length === 1 &&
                node.holdNodes.length === 0 &&
                node.noteNodes[0].notes.every(
                    (note) => note.type === NoteType.drag,
                )
            ) {
                continue;
            }
            if (timeMap.has(nodeBeats)) {
                continue;
            }
            timeMap.set(nodeBeats, time);
            attachableTimes.push(nodeBeats);
        }
        attachableTimes.sort((a, b) => a - b);
        context.restore();
    }
    draw(beats?: number) {
        beats = beats || this.lastBeats || 0;

        // 放大镜：推进 0.4s 动画，并在放大时把按住的那个音符摆到中心
        this.magnifier.tick();

        /*
         * 主视图居中用**按下那一刻**的锚点（`zoomAnchor`），不是 `magnifier.anchor`。
         *
         * `magnifier.anchor` 拖动时每帧都会跟着节点走（局部视图靠它刷新），
         * 拿它算 `positionBasis` 会自激：位置变 → 视野变 → 世界坐标换算变
         * → 吸附值变 → 位置又变。局部视图跟手、主视图锁死，两者分开。
         */
        /*
         * 视野不因为放大而改变：居中 / 滚动都不做，缩放由 `updateMatrix`
         * 围绕"按住的那一点"完成（见那里的注释）。这样松手回到 1x 时
         * 画面不会跳，`positionBasis` / `lastBeats` 也就不用存基线再还原。
         */
        this.lastBeats = beats;

        this.updateMatrix();
        this.selectionManager.refresh();
        const { context } = this;
        const {
            timeSpan: timeRange,
            timeRatio,

            padding,
        } = this;
        this.drawCoordination(beats);

        const width = this.clippingRect[2];

        const renderLine = (line: JudgeLine, showsFrom: boolean) => {
            // Hold first, so that drag/flicks can be seen
            for (const lists of [line.hnLists, line.nnLists]) {
                for (const [_, list] of lists) {
                    this.drawNNList(list, beats, showsFrom);
                }
            }
        };

        const line = this.target;
        const group = line.group;

        const rendersOtherLines = !this.targetNNList && !group.isDefault();

        if (rendersOtherLines) {
            context.save();
            context.font = `${scaleFont(16, this.logicalWidth)}px Phigros`;
            context.globalAlpha = 0.5;
            const len = group.judgeLines.length;
            for (let i = 0; i < len; i++) {
                const judgeLine = group.judgeLines[i];
                if (judgeLine === line) {
                    continue;
                }
                renderLine(judgeLine, rendersOtherLines);
            }
            context.restore();
        }

        if (this.targetNNList) {
            this.drawNNList(this.targetNNList, beats);
        } else {
            this.selectionManager.setBasePriority(1);
            renderLine(this.target, false);
            this.selectionManager.setBasePriority(0);
        }
        // 绘制侧边音符节点标识
        if (DRAWS_NN && this.targetNNList) {
            context.save();
            context.lineWidth = 3;
            const jump = this.targetNNList.jump;
            const averageBeats = jump.averageBeats;
            const start = Math.floor(beats / averageBeats);
            const end = Math.ceil((beats + timeRange) / averageBeats);
            const array = jump.array;
            const array2 =
                this.targetNNList instanceof HNList
                    ? this.targetNNList.holdTailJump.array
                    : null;
            let lastNode = null;
            let color = COLOR_1;
            const MINOR_SCALE_COUNT = jump.MINOR_SCALE_COUNT;
            const minorAverageBeats =
                jump.averageBeats / jump.MINOR_SCALE_COUNT;
            const x = width / 2 - 10;
            const x2 = -width / 2 + 10;
            const switchColor = () =>
                (context.strokeStyle = color =
                    color === COLOR_1 ? COLOR_2 : COLOR_1);
            for (let i = start; i < end; i++) {
                const scale = array[i] as NNOrTail | NNOrTail[];
                if (!scale) {
                    continue;
                }
                const y = -(i * averageBeats - this.matrixBeats) * timeRatio;
                // console.log(i, y)
                if (Array.isArray(scale)) {
                    for (let j = 0; j < MINOR_SCALE_COUNT; j++) {
                        const node = scale[j];
                        if (node !== lastNode) {
                            switchColor();
                            lastNode = node;
                            context.fillText(
                                node.type === NodeType.TAIL
                                    ? "Tail"
                                    : node.id.toString(),
                                x - 30,
                                y - j * minorAverageBeats * timeRatio,
                            );
                        }
                        drawLine(
                            context,
                            x - 4,
                            y - j * minorAverageBeats * timeRatio,
                            x,
                            y - (j + 1) * minorAverageBeats * timeRatio + 5,
                        );
                    }
                } else {
                    if (scale !== lastNode) {
                        switchColor();
                        lastNode = scale;
                    }
                    context.fillText(
                        scale.type === NodeType.TAIL
                            ? "Tail"
                            : scale.id.toString(),
                        x - 30,
                        y,
                    );
                    drawLine(
                        context,
                        x - 10,
                        y,
                        x + 10,
                        y - averageBeats * timeRatio + 5,
                    );
                }
            }
            if (array2)
                for (let i = start; i < end; i++) {
                    const scale = array2[i] as NNOrTail | NNOrTail[];
                    if (!scale) {
                        continue;
                    }
                    const y = -(i * averageBeats - this.matrixBeats) * timeRatio;
                    // console.log(i, y)
                    if (Array.isArray(scale)) {
                        for (let j = 0; j < MINOR_SCALE_COUNT; j++) {
                            const node = scale[j];
                            if (node !== lastNode) {
                                switchColor();
                                lastNode = node;
                                context.fillText(
                                    node.type === NodeType.TAIL
                                        ? "Tail"
                                        : `${node.id} (${timeToString(node.startTime)}-${timeToString(node.endTime)})`,
                                    x2 + 10,
                                    y - j * minorAverageBeats * timeRatio,
                                );
                            }
                            drawLine(
                                context,
                                x2 - 4,
                                y - j * minorAverageBeats * timeRatio,
                                x2,
                                y - (j + 1) * minorAverageBeats * timeRatio + 5,
                            );
                        }
                    } else {
                        if (scale !== lastNode) {
                            switchColor();
                            lastNode = scale;
                        }
                        context.fillText(
                            scale.type === NodeType.TAIL
                                ? "Tail"
                                : `${scale.id} (${timeToString(scale.startTime)}-${timeToString(scale.endTime)})`,
                            x2 + 10,
                            y,
                        );
                        drawLine(
                            context,
                            x2 - 10,
                            y,
                            x2 + 10,
                            y - averageBeats * timeRatio + 5,
                        );
                    }
                }
            context.restore();
        }
        if (this.state === NotesEditorState.selectingScope) {
            const { startingCanvasPoint, canvasPoint } = this;
            context.save();
            context.lineWidth = 3;
            context.strokeStyle = this.scopingColor;
            context.strokeRect(
                startingCanvasPoint.x,
                startingCanvasPoint.y,
                canvasPoint.x - startingCanvasPoint.x,
                canvasPoint.y - startingCanvasPoint.y,
            );
            context.restore();
        }

        this.drawn = false;
        // 放大时 `beats` 是为了居中算出来的临时值，不能写回视野
        if (!this.magnifier.zooming) this.lastBeats = beats;
        // 拖动预览（ghost）和放置预览同一层：音符之上、按钮之下
        this.drawGhosts();
        this.drawPreview(beats);

        // 局部放大视图盖在内容上、按钮下面
        this.drawMagnifier();

        // 画在最后：编辑器自己的背景填充会把前面画的盖住
        this.drawToolbar();
    }

    /** 侧边局部放大视图（按住元素时才有） */
    private drawMagnifier(): void {
        if (!this.magnifier.active) return;

        const [, , width, height] = this.clippingRect;
        const rect = insetRect(
            width,
            height,
            this.padding,
            this.magnifier.pointer
        );
        const { context } = this;

        /*
         * 必须先把变换清成屏幕坐标：`drawPreview` 出来时 context 还带着相机
         * 变换（`translate` + 缩放），直接画的话局部视图会跑到画布外面 ——
         * 表现就是"根本没显示"。
         */
        context.save();
        this.setScreenTransform();

        this.magnifier.drawInset(context, rect, (inner, scale, anchor) =>
            this.paintMagnified(inner, scale, anchor, rect[2])
        );

        context.restore();
    }

    /**
     * 局部视图内容：网格 + 选中音符。
     *
     * 调用时坐标系原点已在框中心，`scale` 是相对主视图的倍率
     *（局部始终比主视图高一档）。
     */
    private paintMagnified(
        context: CanvasRenderingContext2D,
        scale: number,
        anchor: { x: number; y: number },
        size: number
    ): void {
        // `positionRatio` / `timeRatio` 已经含主视图倍率，这里只补"相对主视图
        // 再放大"的那一档（局部恒比主视图高一档）
        const factor = scale / Math.max(1, this.magnifier.zoom);
        const unitX = this.positionRatio * factor;
        const unitT = this.timeRatio * factor;
        const half = size / 2;

        // 这个小窗格能装下的世界范围
        const halfValue = unitX > 0 ? half / unitX : 0;
        const halfBeats = unitT > 0 ? half / unitT : 0;

        context.save();
        context.font = `${Math.max(9, Math.round(size * 0.075))}px system-ui, sans-serif`;
        context.textAlign = "left";
        context.textBaseline = "top";
        context.lineWidth = 1;

        /*
         * 局部视图 = 主视图的**下一档**，网格也按同一套 `gridSubdivision`
         * 往前推一档（`drawCoordination` 用 `gridSubdivision(zoom)`，
         * 这里用 `gridSubdivision(localZoom)`），两边才是同一条规则。
         */
        const subLocal = this.gridSubdivision(this.magnifier.localZoom);
        const valueStep = this.positionGridSpan / subLocal;
        const startValue =
            Math.ceil((anchor.x - halfValue) / valueStep) * valueStep;

        for (let value = startValue; value <= anchor.x + halfValue; value += valueStep) {
            const x = (value - anchor.x) * unitX;

            context.strokeStyle = "rgba(255, 170, 120, 0.35)";
            context.beginPath();
            context.moveTo(x, -half);
            context.lineTo(x, half);
            context.stroke();

            context.fillStyle = "rgba(255, 190, 140, 0.95)";
            context.fillText(
                formatGridValue(value, valueStep),
                Math.min(x + 2, half - 2),
                -half + 2
            );
        }

        /*
         * 时间方向要和主视图**同一个密度**：主视图一拍里有 `timeDivisor`
         * 个小格，放大时再乘 `gridSubdivision`；小窗口是再高一档，
         * 所以用 `localZoom` 的细分。
         */
        const timeStep = this.timeGridSpan / (this.timeDivisor * subLocal);
        const startBeat =
            Math.ceil((anchor.y - halfBeats) / timeStep) * timeStep;

        for (let beat = startBeat; beat <= anchor.y + halfBeats; beat += timeStep) {
            const y = -(beat - anchor.y) * unitT;

            context.strokeStyle = "rgba(140, 200, 255, 0.28)";
            context.beginPath();
            context.moveTo(-half, y);
            context.lineTo(half, y);
            context.stroke();

            // 拍数用带分数写：`2 1/4` 画成上下两行 + 一条横线
            const { whole, numerator, denominator } = splitBeats(
                beat,
                timeStep
            );

            context.fillStyle = "rgba(160, 210, 255, 0.95)";
            drawBeatLabel(
                context,
                -half + 2,
                Math.max(-half + 6, y),
                whole,
                numerator,
                denominator,
                Math.max(9, Math.round(size * 0.075))
            );
        }

        context.restore();

        /*
         * 音符：画在**实际吸附到的位置**上，不是中心。
         *
         * 中心是手指（绿球），音符会跳到最近的吸附点 —— 这样才看得出
         * "松手会落在哪"。两个都画在中心的话，吸附与否完全没有反馈。
         */
        const note = this.selectedNote;

        if (note) {
            const width = this.noteWidth;
            const height = this.noteHeight;
            const snappedX = this.pointedPositionX ?? anchor.x;
            const snappedBeats = this.pointedTime
                ? TC.toBeats(this.pointedTime)
                : anchor.y;
            const x = (snappedX - anchor.x) * unitX;
            const y = -(snappedBeats - anchor.y) * unitT;

            context.drawImage(
                this.respack.getNoteFromType(note.type),
                x - width / 2,
                y - height / 2,
                width,
                height
            );
        }

        /*
         * 指针位置：绿色半透明小球，**压在贴图上**（半透明，不挡识别）。
         *
         * 半径跟小窗尺寸走，和事件小窗保持一致 —— 别按音符贴图的宽度算，
         * 那个比事件节点大好几倍。
         */
        context.fillStyle = "rgba(80, 220, 140, 0.45)";
        context.beginPath();
        context.arc(0, 0, Math.max(5, size * 0.05), 0, Math.PI * 2);
        context.fill();
    }
    /**
     *
     * @param tree
     * @param beats
     * @param showsFrom 指定是否展示Note来自于哪个NNList
     * @returns
     */
    drawNNList(tree: NNList, beats: number, showsFrom: boolean = false) {
        const timeRange = this.timeSpan;
        let noteNode = tree.getNodeAt(beats, true);
        if (noteNode.type === NodeType.TAIL) {
            return;
        }
        while (
            !(noteNode.type === NodeType.TAIL) &&
            TC.toBeats(noteNode.startTime) < beats + timeRange
        ) {
            const notes = noteNode.notes,
                length = notes.length;
            // 记录每个positionX处的Note数量
            const posMap = new Map<number, number>();
            for (let i = 0; i < length; i++) {
                const note = notes[i];
                const posX = note.positionX;
                const count = posMap.get(note.positionX) || 0;

                // 正在拖的音符只画 ghost，真实副本先不画（否则看着是双份）
                if (this.dragGhost?.has(note)) continue;

                this.drawNote(beats, note, count, showsFrom);
                posMap.set(posX, count + 1);
            }
            noteNode = noteNode.next; // 这句之前忘了，卡死了，特此留念（
        }
    }
    drawNote(beats: number, note: Note, nth: number, showsFrom: boolean) {
        const context = this.context;
        const {
            timeRatio,

            padding,
            matrix,
            clippingRect,

            respack,
        } = this;
        const start = TC.toBeats(note.startTime) - this.matrixBeats;
        const end = TC.toBeats(note.endTime) - this.matrixBeats;
        const { x: posX, y: posY } = new Coordinate(note.positionX, start).mul(
            matrix,
        );
        const NOTE_WIDTH = this.noteWidth;
        const NOTE_HEIGHT = this.noteHeight;
        const posLeft = posX - NOTE_WIDTH / 2;
        const posRight = posX + NOTE_WIDTH / 2;
        const tooLeft = posRight < -clippingRect[2] / 2;
        const tooRight = posLeft > clippingRect[2] / 2;
        if (tooLeft || tooRight) {
            // 超出画布范围，写点字作为提醒
            context.save();
            context.fillStyle = "#ddd";
            context.font = `${scaleFont(50, this.logicalWidth)}px phigros`;
            if (tooLeft) {
                context.fillText("←!!", -OFFSCREEN_HINT_OFFSET, posY);
            } else {
                context.fillText("!!→", +OFFSCREEN_HINT_OFFSET, posY);
            }
            context.restore();
            return;
        }
        const isHold = note.type === NoteType.hold;
        let rad: number;
        if (nth !== 0) {
            // 一尺之棰，日取其半，万世不竭
            rad = Math.PI * (1 - Math.pow(2, -nth));
            context.save();
            context.translate(posX, posY);
            context.rotate(rad);
            context.drawImage(
                respack.getNoteFromType(note.type),
                -NOTE_WIDTH / 2,
                -NOTE_HEIGHT / 2,
                NOTE_WIDTH,
                NOTE_HEIGHT,
            );

            if (this.notesSelection.has(note)) {
                context.save();
                context.fillStyle = "#3F38";
                context.fillRect(
                    -NOTE_WIDTH / 2,
                    -NOTE_HEIGHT / 2,
                    NOTE_WIDTH,
                    NOTE_HEIGHT,
                );
                context.restore();
            } else if (this.selectedNote === note && !this.selectingTail) {
                context.drawImage(
                    Images.SELECT_NOTE,
                    -NOTE_WIDTH / 2,
                    -NOTE_HEIGHT / 2,
                    NOTE_WIDTH,
                    NOTE_HEIGHT,
                );
            }
            context.restore();
            this.selectionManager.add({
                target: note,
                centerX: posX,
                centerY: posY,
                width: NOTE_WIDTH,
                height: NOTE_HEIGHT,
                rad,
                priority: isHold ? 1 : 2,
            });
        } else {
            const posTop = posY - NOTE_HEIGHT / 2;
            context.drawImage(
                respack.getNoteFromType(note.type),
                posLeft,
                posTop,
                NOTE_WIDTH,
                NOTE_HEIGHT,
            );
            if (showsFrom)
                context.fillText(
                    note.parentNode.parentSeq.parentLine.id + "",
                    posLeft + NOTE_WIDTH / 2,
                    posTop + NOTE_HEIGHT + 20,
                );

            /*
             * 先画 HOLD_BODY，再画选中标记：
             * 之前标记画在身体后面，拖尾时尾标会被身体盖掉，看起来永远标在头上。
             */
            if (isHold) {
                context.drawImage(
                    respack.HOLD_BODY,
                    posLeft,
                    -end * timeRatio,
                    NOTE_WIDTH,
                    (end - start) * timeRatio - NOTE_HEIGHT / 2,
                );
            }

            if (this.wholeHold === note && isHold) {
                context.save();
                context.strokeStyle = "#65e4ff";
                context.lineWidth = 2;
                context.strokeRect(
                    posLeft,
                    -end * timeRatio,
                    NOTE_WIDTH,
                    (end - start) * timeRatio + NOTE_HEIGHT / 2,
                );
                context.restore();
            } else if (this.selectedNote === note && this.selectingTail && isHold) {
                // 选中的是尾：单独标记在尾端（头标不再绘制）
                context.drawImage(
                    Images.SELECT_NOTE,
                    posLeft,
                    -end * timeRatio,
                    NOTE_WIDTH,
                    NOTE_HEIGHT,
                );
            } else if (this.notesSelection.has(note)) {
                context.save();
                context.fillStyle = "#3F38";
                context.fillRect(posLeft, posTop, NOTE_WIDTH, NOTE_HEIGHT);
                context.restore();
            } else if (this.selectedNote === note) {
                context.drawImage(
                    Images.SELECT_NOTE,
                    posLeft,
                    posTop,
                    NOTE_WIDTH,
                    NOTE_HEIGHT,
                );
            }
            this.selectionManager.add({
                target: note,
                centerX: posX,
                centerY: posY,
                height: NOTE_HEIGHT,
                width: NOTE_WIDTH,
                priority: isHold ? 1 : 2,
            });
        }

        if (isHold) {
            this.selectionManager.add({
                target: new HoldTail(note),
                left: posLeft,
                top: -end * timeRatio,
                height: NOTE_HEIGHT,
                width: NOTE_WIDTH,
                priority: 1,
            });
            this.selectionManager.add({
                target: note,
                left: posLeft,
                top: -end * timeRatio,
                height: (end - start) * timeRatio,
                width: NOTE_WIDTH,
                priority: 0,
            });
        }
    }

    /**
     * 如果你觉得positionBasis难用，就用这个
     * @param positionX
     */
    setValueAsCenter(positionX: number) {
        this.positionBasis = -(positionX * this.positionRatio);
    }

    paste(deletesOriginal: boolean = false, keepOriginalList: boolean = false) {
        const { clipboard, lastBeats } = this;
        if (!clipboard || clipboard.size === 0) {
            return;
        }
        if (!lastBeats) {
            return;
        }
        const notes = [...clipboard];
        notes.sort((a: Note, b: Note) =>
            TC.gt(a.startTime, b.startTime) ? 1 : -1,
        );
        const startTime: TimeT = notes[0].startTime;
        // const portions: number = Math.round(timeDivisor * lastBeats);
        const dest: TimeT = this.pointedTime;
        const offset: TimeT = TC.sub(dest, startTime);

        const newNotes: Note[] = notes.map((n) => n.clone(offset));
        if (keepOriginalList) {
            if (notes.some((n) => !n.parentNode)) {
                return;
            }
            if (deletesOriginal) {
                this.operationList.tryDo(
                    () =>
                        new O.ComplexOperation(
                            new O.ComplexOperation(
                                ...newNotes.map((n, i) => {
                                    return new O.NoteAddOperation(
                                        n,
                                        notes[
                                            i
                                        ]!.parentNode.parentSeq.getNodeOf(
                                            n.startTime,
                                        ),
                                    );
                                }),
                            ),
                            new O.MultiNoteDeleteOperation(notes),
                        ),
                );
            } else {
                this.operationList.tryDo(
                    () =>
                        new O.ComplexOperation(
                            ...newNotes.map((n, i) => {
                                return new O.NoteAddOperation(
                                    n,
                                    notes[i]!.parentNode.parentSeq.getNodeOf(
                                        n.startTime,
                                    ),
                                );
                            }),
                        ),
                );
            }
        } else {
            const selected = this.targetNNList;
            // 选中的 HN/NNList 能全部合法接收这批音符时，直接粘到该列表；
            // 否则按音符自身的 speed / yOffset 走默认列表查询分下去
            const allFit =
                !!selected &&
                newNotes.every((note) => this.noteFitsList(note, selected));
            const addOperation = allFit
                ? new O.ComplexOperation(
                      ...newNotes.map(
                          (note) =>
                              new O.NoteAddOperation(
                                  note,
                                  selected.getNodeOf(note.startTime),
                              ),
                      ),
                  )
                : new O.MultiNoteAddOperation(newNotes, this.target);

            if (deletesOriginal) {
                this.operationList.tryDo(
                    () =>
                        new O.ComplexOperation(
                            addOperation,
                            new O.MultiNoteDeleteOperation(notes),
                        ),
                );
            } else {
                this.operationList.tryDo(() => addOperation);
            }
        }
        this.notesSelection = new Set<Note>(newNotes);
        this.dispatchEvent(new KPANoteScopselectedEvent(this.notesSelection));
    }

    /** 音符能否合法进入指定 NNList（类型 / 速度 / yOffset 区间一致） */
    private noteFitsList(note: Note, list: NNList): boolean {
        if ((list instanceof HNList) !== (note.type === NoteType.hold)) {
            return false;
        }

        return (
            note.speed === list.speed &&
            Math.abs(list.medianYOffset - note.yOffset) <=
                Environment.NNLIST_Y_OFFSET_HALF_SPAN
        );
    }

    /**
     * 按热键动作粘贴。
     *
     * 智能模式（没按 `Alt` / `Shift`）：剪贴板里的音符**全部来自当前这条
     * NNList** 时直接粘 —— 此时「保持原序列」和「聚合到当前」本来就是同一件
     * 事。其他情况先按聚合处理，并提示还有强制选项。
     *
     * 不一律弹窗是因为：复制同一行里的音符、原地微调是最常见的用法，每次都
     * 问会烦。跨行才值得让用户决策。
     */
    private pasteByHotkey(action: HotkeyAction): void {
        const clipboard = this.clipboard;

        if (!clipboard || clipboard.size === 0) {
            /*
             * `Ctrl+X` 空剪贴板时多说一句：这个键不是「剪切」，而是「粘贴后
             * 删源」，没有东西可粘就什么也做不了。用户按 X 的预期是剪切，
             * 不讲清楚会以为坏了。
             */
            if (action.endsWith("cut")) {
                const keys = mainPasteKeys();

                this.notify(
                    messages.PASTE_EXPLAIN_CUT(keys.copy, keys.paste, keys.cut),
                    "info",
                );
            } else {
                this.notify(messages.PASTE_EMPTY(), "info");
            }

            return;
        }

        const notes = [...clipboard];

        // 复制 → 删掉源 → 再粘：`paste()` 会因为 `!parentNode` 静默返回
        if (notes.some((note) => !note.parentNode)) {
            this.notify(messages.PASTE_SOURCE_GONE(), "error");

            return;
        }

        const deletesOriginal = action.endsWith("cut");
        const origin = notes[0]!.parentNode.parentSeq;
        const sameOrigin = notes.every(
            (note) => note.parentNode.parentSeq === origin,
        );
        /** 剪贴板全来自当前正在看的这条 NNList */
        const atCurrent = sameOrigin && origin === this.targetNNList;

        let keepOriginal: boolean;

        if (action.startsWith("paste.origin")) {
            keepOriginal = true;
        } else if (action.startsWith("paste.current")) {
            keepOriginal = false;
        } else if (atCurrent) {
            // 同源同列表：两种落点等价，随便挑一种
            keepOriginal = false;
        } else {
            /*
             * 智能模式遇到跨列表：先按「聚合到当前」落地，再把两个强制键告诉
             * 用户。等 canvas 弹窗做好之后，这里换成询问。
             */
            keepOriginal = false;
            this.notify(
                messages.PASTE_SMART_FALLBACK(
                    describeBinding(DEFAULT_HOTKEYS["paste.origin.keep"]),
                    describeBinding(DEFAULT_HOTKEYS["paste.current.keep"]),
                ),
                "info",
            );
        }

        this.paste(deletesOriginal, keepOriginal);
    }

    /**
     * 往页面派一条提示。
     *
     * 画布自己弹不了 toast（那是 app 层的事）。文本已经在 `messages` 里按
     * 当前语言取好了，页面拿到直接显示。
     */
    private notify(message: string, level: "info" | "error"): void {
        this.dispatchEvent(
            Object.assign(new Event("notify"), { message, level }),
        );
    }

    copy(): void {
        this.clipboard = this.notesSelection;
        this.notesSelection = new Set<Note>();
    }

    // begin 以下朝生夕死，不配置不可读的状态。如果你觉得哪个应该是可读的，请提issue拷打杨哲思
    private selectionManager: SelectionManager<Note | HoldTail>;
    private startingPoint: Coordinate;
    private startingCanvasPoint: Coordinate;
    private canvasPoint: Coordinate;
    private selectingTail: boolean;
    private wasEditing: boolean;
    private pointedPositionX: number;

    private attachableTimes: number[] = [];
    /** 从f64（TC.toBeats(time)）到TimeT的映射 */
    private timeMap: Map<number, TimeT> = new Map();
    private pointedTime: TimeT;
    private drawn: boolean;

    private elementMatrix: Matrix33;
    private elementMatrixInverted: Matrix33;
    private matrix: Matrix33;
    private matrixInverted: Matrix33;
    private canvasMatrix: Matrix33;
    private canvasMatrixInverted: Matrix33;
    // end 朝生夕死

    // start 这些也是内部使用，但是活得久（可能）
    private lastBeats: number;
    private mouseIn: boolean;
    // end
}
