// Generated from sdk/author for host-provided virtual modules; do not edit.
// Packaging excludes .d.ts files; init and preview copy this asset to .minimax-plugin/types/mcode-plugin-extension/index.d.ts.
declare module '@minimax/mcode-plugin-extension' {
  type SPACING_TOKENS = readonly ["1", "1.5", "2", "3", "4", "5", "6"];
  export type SpacingToken = (SPACING_TOKENS)[number];
  type SIZE_TOKENS = readonly ["xs", "sm", "base", "lg"];
  export type SizeToken = (SIZE_TOKENS)[number];
  type WEIGHT_TOKENS = readonly ["default", "medium", "semibold"];
  export type WeightToken = (WEIGHT_TOKENS)[number];
  type TONE_TOKENS = readonly ["primary", "secondary", "tertiary", "accent", "danger", "success", "warning"];
  export type ToneToken = (TONE_TOKENS)[number];
  type HexColor = `#${string}`;
  type ColorValue = ToneToken | HexColor;
  type PercentWidth = `${number}%`;
  export type SignedPercent = `${number}%` | `-${number}%`;
  export type DimensionValue = number | PercentWidth;
  export type OffsetValue = number | SignedPercent;
  export type OpacityValue = number;
  export type ZIndexValue = number;
  export type DisplayValue = "flex" | "none";
  export type VisibilityValue = "visible" | "hidden";
  export type PositionValue = "relative" | "absolute";
  export type AlignSelfValue = "auto" | "start" | "center" | "end" | "stretch";
  export type PortalTarget = "site";
  export type PortalValue = boolean | PortalTarget;
  type RADIUS_TOKENS = readonly ["sm", "md", "lg", "full"];
  export type RadiusToken = (RADIUS_TOKENS)[number];
  type BOX_DIRECTIONS = readonly ["row", "column"];
  export type BoxDirection = (BOX_DIRECTIONS)[number];
  type BOX_ALIGNS = readonly ["start", "center", "end", "stretch"];
  export type BoxAlign = (BOX_ALIGNS)[number];
  type BOX_JUSTIFIES = readonly ["start", "center", "end", "between"];
  export type BoxJustify = (BOX_JUSTIFIES)[number];
  type HOVER_DISPLAYS = readonly ["flex", "none", "show", "hide"];
  export type HoverDisplay = (HOVER_DISPLAYS)[number];
  type BUTTON_VARIANTS = readonly ["default", "plain"];
  export type ButtonVariant = (BUTTON_VARIANTS)[number];
  type BUTTON_ROLES = readonly ["dismiss"];
  export type ButtonRole = (BUTTON_ROLES)[number];
  export const ICON_NAMES: readonly [
      "plus", "minus", "check", "close", "search", "refresh", "settings", "edit", "trash",
      "copy", "link", "external-link", "file", "folder", "code", "terminal", "play", "stop",
      "kanban", "list", "info", "warning", "error", "star", "user", "clock", "calendar", "bug",
      "branch", "plugin", "chevron-right", "chevron-down", "more"
    ];
  export type IconName = (typeof ICON_NAMES)[number];
  export const Icon: {
      readonly [N in IconName]: N;
  };
  export type ElementName = "Box" | "Text" | "Markdown" | "Code" | "Tag" | "Button" | "Input" | "Select" | "Switch" | "Spinner" | "Progress" | "Link" | "Svg" | "Island";
  export const ELEMENT_NAMES: readonly [
      "Box", "Text", "Markdown", "Code", "Tag", "Button", "Input", "Select", "Switch",
      "Spinner", "Progress", "Link", "Svg", "Island"
    ];
  type IslandElementName = Exclude<ElementName, "Island">;
  type HoverVisibilityRule = {
      readonly display?: Exclude<HoverDisplay, "show" | "hide">;
      readonly visibility?: VisibilityValue;
  } | {
      readonly display: "show" | "hide";
      readonly visibility?: never;
  };
  export type BaseHoverProps = HoverVisibilityRule & {
      readonly opacity?: OpacityValue;
      readonly scope?: string;
  };
  export type BoxHoverProps = BaseHoverProps & {
      readonly background?: ColorValue;
      readonly border?: boolean;
  };
  export type TextHoverProps = BaseHoverProps & {
      readonly tone?: ColorValue;
      readonly background?: ColorValue;
  };
  export interface CommonLayoutProps {
      readonly display?: DisplayValue;
      readonly visibility?: VisibilityValue;
      readonly opacity?: OpacityValue;
      readonly position?: PositionValue;
      readonly top?: OffsetValue;
      readonly right?: OffsetValue;
      readonly bottom?: OffsetValue;
      readonly left?: OffsetValue;
      readonly zIndex?: ZIndexValue;
      readonly portal?: PortalValue;
      readonly minWidth?: DimensionValue;
      readonly maxWidth?: DimensionValue;
      readonly minHeight?: DimensionValue;
      readonly maxHeight?: DimensionValue;
      readonly grow?: boolean;
      readonly shrink?: boolean;
      readonly alignSelf?: AlignSelfValue;
      readonly margin?: SpacingToken;
      readonly marginX?: SpacingToken;
      readonly marginY?: SpacingToken;
      readonly marginTop?: SpacingToken;
      readonly marginRight?: SpacingToken;
      readonly marginBottom?: SpacingToken;
      readonly marginLeft?: SpacingToken;
  }
  export interface CommonStyleProps<THover = BaseHoverProps> extends CommonLayoutProps {
      readonly width?: DimensionValue;
      readonly height?: DimensionValue;
      readonly hover?: THover;
  }
  interface BoxPresentationProps extends CommonStyleProps<BoxHoverProps> {
      readonly padding?: SpacingToken;
      readonly gap?: SpacingToken;
      readonly direction?: BoxDirection;
      readonly align?: BoxAlign;
      readonly justify?: BoxJustify;
      readonly wrap?: boolean;
      readonly border?: boolean;
      readonly radius?: RadiusToken;
      readonly background?: ColorValue;
      readonly scope?: string;
      readonly scrollX?: boolean;
      readonly paddingX?: SpacingToken;
      readonly paddingY?: SpacingToken;
  }
  interface TextPresentationProps extends CommonStyleProps<TextHoverProps> {
      readonly size?: SizeToken;
      readonly weight?: WeightToken;
      readonly tone?: ColorValue;
      readonly background?: ColorValue;
      readonly truncate?: boolean;
      readonly mono?: boolean;
      readonly tabular?: boolean;
      readonly maxLines?: number;
  }
  interface MarkdownPresentationProps extends CommonStyleProps<BaseHoverProps> {
      readonly text: string;
      readonly dim?: boolean;
  }
  interface CodePresentationProps extends CommonStyleProps<BaseHoverProps> {
      readonly source: string;
      readonly language?: string;
      readonly wrap?: boolean;
  }
  interface TagPresentationProps extends CommonStyleProps<BaseHoverProps> {
      readonly label: string;
      readonly tone?: ToneToken;
  }
  interface ButtonPresentationProps extends CommonStyleProps<BaseHoverProps> {
      readonly label: string;
      readonly tone?: ToneToken;
      readonly size?: SizeToken;
      readonly disabled?: boolean;
      readonly icon?: IconName;
      readonly variant?: ButtonVariant;
      readonly role?: ButtonRole;
  }
  interface InputPresentationProps extends CommonStyleProps<BaseHoverProps> {
      readonly value?: string;
      readonly placeholder?: string;
      readonly label?: string;
      readonly rows?: number;
      readonly submitLabel?: string;
  }
  export interface SelectOption {
      readonly value: string;
      readonly label: string;
  }
  interface SelectPresentationProps extends CommonStyleProps<BaseHoverProps> {
      readonly value?: string;
      readonly options: readonly SelectOption[];
      readonly label?: string;
  }
  interface SwitchPresentationProps extends CommonStyleProps<BaseHoverProps> {
      readonly checked: boolean;
      readonly label?: string;
  }
  interface SpinnerPresentationProps extends CommonStyleProps<BaseHoverProps> {
      readonly label?: string;
  }
  interface ProgressPresentationProps extends CommonStyleProps<BaseHoverProps> {
      readonly label: string;
      readonly value?: number;
      readonly max?: number;
      readonly valueText?: string;
      readonly tone?: ColorValue;
  }
  interface LinkPresentationProps extends CommonStyleProps<BaseHoverProps> {
      readonly href: string;
      readonly label?: string;
      readonly size?: SizeToken;
  }
  interface SvgPresentationProps extends CommonLayoutProps {
      readonly source: string;
      readonly alt?: string;
      readonly width?: number | PercentWidth;
      readonly height?: number;
      readonly hover?: BaseHoverProps;
  }
  export type Json = null | boolean | number | string | Json[] | {
      [key: string]: Json;
  };
  export interface Handle {
      readonly plugin: string;
      readonly handle: number;
  }
  export interface RenderCatalogElement {
      readonly type: ElementName;
      readonly key?: string;
      readonly props: Readonly<Record<string, Json | Handle>>;
      readonly children?: readonly RenderNode[];
  }
  export interface RenderHostNode {
      readonly type: "host";
  }
  export type RenderElement = RenderCatalogElement | RenderHostNode;
  export type RenderNode = string | RenderElement;
  export type RenderTree = RenderNode | readonly RenderNode[];
  export interface TreeLimits {
      readonly maxNodes: number;
      readonly maxDepth: number;
      readonly maxBytes: number;
      readonly maxTextLength: number;
      readonly maxHostNodes: number;
  }
  export const TREE_LIMITS: TreeLimits;
  export type ExtensionThemeAnchor = "surface-0" | "text-primary" | "surface-1" | "text-secondary" | "text-tertiary" | "accent" | "border";
  export interface BackdropSiteProps {
      readonly plugin: string;
      readonly scene: string;
      readonly revision: number;
  }
  export interface AbovePromptRow {
      readonly plugin: string;
      readonly tree: RenderTree;
  }
  export type FloatingSiteProps = Readonly<Record<string, never>>;
  export type FloatingRow = AbovePromptRow;
  export interface FloatingListSiteProps {
      readonly rows: readonly FloatingRow[];
  }
  export interface AbovePromptListSiteProps {
      readonly rows: readonly AbovePromptRow[];
  }
  type SPINNER_MODES = readonly ["requesting", "thinking", "tool-use", "responding"];
  export type SpinnerMode = (SPINNER_MODES)[number];
  export interface SpinnerSiteProps {
      readonly word: string;
      readonly message: string | null;
      readonly suffix: string;
      readonly mode: SpinnerMode;
  }
  export type UserMessageOrigin = {
      readonly kind: "user";
  } | {
      readonly kind: "plugin";
      readonly plugin: string;
  };
  export interface UserMessageSiteProps {
      readonly text: string;
      readonly origin: UserMessageOrigin;
      readonly isExpanded: boolean;
  }
  export interface AssistantMessageSiteProps {
      readonly text: string;
      readonly isFirstOfReply: boolean;
  }
  export interface ToolUseSiteProps {
      readonly toolCallId: string;
      readonly tool: string;
      readonly server?: string;
      readonly input: Json;
      readonly isRunning: boolean;
      readonly isErrored: boolean;
      readonly isInterrupted: boolean;
      readonly isExpanded?: boolean;
      readonly output?: Json;
  }
  export interface ToolResultSiteProps {
      readonly toolCallId: string;
      readonly tool: string;
      readonly server?: string;
      readonly output: Json;
      readonly isErrored: boolean;
      readonly isExpanded?: boolean;
  }
  export interface ToolGroupCall {
      readonly toolCallId: string;
      readonly tool: string;
      readonly server?: string;
      readonly input: Json;
      readonly isRunning: boolean;
      readonly isErrored: boolean;
      readonly isInterrupted: boolean;
      readonly output?: Json;
  }
  export interface ToolGroupSiteProps {
      readonly calls: readonly ToolGroupCall[];
      readonly isActive: boolean;
      readonly isExpanded: boolean;
      readonly isCallsOnly: boolean;
  }
  export interface ExtensionCommandSpec {
      readonly name: string;
      readonly description: string;
      readonly argumentHint?: string;
  }
  export interface ExtensionCommandItem extends ExtensionCommandSpec {
      readonly pluginId: string;
      readonly displayName?: string;
  }
  export interface IslandPointerEvent {
      readonly type: "down" | "move" | "up" | "enter" | "leave";
      readonly x: number;
      readonly y: number;
      readonly fine?: {
          readonly x: number;
          readonly y: number;
      };
      readonly button?: "left" | "middle" | "right";
      readonly shift?: true;
      readonly alt?: true;
      readonly ctrl?: true;
  }
  export interface IslandKeyEvent {
      readonly key: string;
      readonly ctrl?: true;
      readonly shift?: true;
      readonly meta?: true;
  }
  interface Disposable$1 {
      dispose(): void;
  }
  export interface McpContent {
      readonly type: string;
      readonly [field: string]: Json;
  }
  export interface McpResult {
      readonly content: readonly McpContent[];
      readonly isError?: boolean;
  }
  export type McpCallOutcome = "not_dispatched" | "provider_reported" | "unknown_after_dispatch";
  export interface McpCallOptions {
      readonly signal?: AbortSignal;
  }
  export interface HttpFetchInit {
      readonly method?: string;
      readonly headers?: Readonly<Record<string, string>>;
      readonly body?: string;
      readonly signal?: AbortSignal;
  }
  export interface HttpFetchResponse {
      readonly status: number;
      readonly ok: boolean;
      readonly headers: Readonly<Record<string, string>>;
      readonly text: string;
  }
  export interface ExtensionHttp {
      fetch(url: string, init?: HttpFetchInit): Promise<HttpFetchResponse>;
  }
  export interface StoreChange {
      readonly key: string;
      readonly value: Json | undefined;
  }
  export interface ExtensionStore {
      get(key: string): Promise<Json | undefined>;
      set(key: string, value: Json): Promise<void>;
      delete(key: string): Promise<void>;
      keys(): Promise<string[]>;
      onDidChange(listener: (change: StoreChange) => void | Promise<unknown>): Disposable$1;
  }
  export type ClockCallback = () => void | Promise<unknown>;
  export interface ExtensionClock {
      after(ms: number, fn: ClockCallback): Disposable$1;
      every(ms: number, fn: ClockCallback): Disposable$1;
      now(): number;
  }
  export interface ToastOptions {
      readonly tone?: "secondary" | "success" | "warning" | "danger";
  }
  export interface PaneOpenOptions {
      readonly id: string;
      readonly title: string;
      readonly focus?: boolean;
  }
  export interface ExtensionUi {
      toast(text: string, opts?: ToastOptions): Promise<void>;
      invalidate(): void;
      open(options: PaneOpenOptions): Promise<void>;
      close(id: string): Promise<void>;
  }
  export interface ExtensionThemeGlass {
      readonly blur?: number;
      readonly tint?: string;
      readonly opacity?: number;
  }
  export interface ExtensionThemeBackdrop {
      readonly scene: string;
      readonly blur?: number;
      readonly dim?: number;
      readonly glass?: ExtensionThemeGlass | false;
  }
  export type ExtensionThemeAnchors = Partial<Record<ExtensionThemeAnchor, string>>;
  export interface ExtensionThemeModeColors {
      readonly light?: ExtensionThemeAnchors;
      readonly dark?: ExtensionThemeAnchors;
  }
  export interface ExtensionThemeSet {
      readonly backdrop?: ExtensionThemeBackdrop;
      readonly colors?: ExtensionThemeAnchors | ExtensionThemeModeColors;
  }
  export interface ExtensionTheme {
      set(arg: ExtensionThemeSet): Promise<void>;
      clear(): Promise<void>;
  }
  export type PromptFillMode = "replace" | "append";
  export type PromptFillReason = "draft" | "modal" | "no-composer";
  export type PromptFillResult = {
      readonly written: true;
  } | {
      readonly written: false;
      readonly reason: PromptFillReason;
  };
  export type PromptSuggestReason = "draft-not-empty" | "turn-running" | "dismissed" | "no-turn" | "no-composer";
  export type PromptSuggestResult = {
      readonly isShown: true;
  } | {
      readonly isShown: false;
      readonly reason: PromptSuggestReason;
  };
  export interface ExtensionPrompt {
      fill(args: {
          readonly text: string;
          readonly mode?: PromptFillMode;
      }): Promise<PromptFillResult>;
      suggest(args: {
          readonly text: string;
      }): Promise<PromptSuggestResult>;
      read(): Promise<{
          readonly text: string;
      }>;
  }
  export interface SessionContextPart {
      readonly kind: string;
      readonly tokens: number;
  }
  export interface SessionContextUsage {
      readonly window: number;
      readonly tokens?: number;
      readonly percent?: number;
      readonly breakdown?: readonly SessionContextPart[];
  }
  export type ModelUsage = {
      readonly inputTokens: number;
      readonly outputTokens: number;
      readonly cacheReadTokens: number;
      readonly cacheWriteTokens: number;
  };
  export interface SessionUsage {
      readonly startedAt: number;
      readonly context: SessionContextUsage;
      readonly totals?: ModelUsage;
      readonly rateLimits: readonly never[];
  }
  export interface ExtensionSession {
      readonly id: string;
      readonly cwd: string;
      readonly root?: string;
      readonly model: string;
      usage(): Promise<SessionUsage>;
  }
  export interface AgentSpawnSpec {
      readonly prompt: string;
      readonly description?: string;
      readonly agentType?: string;
      readonly model?: string;
  }
  export interface AgentSpawnResult {
      readonly agentId: string;
      readonly model: string;
  }
  export interface AgentInfo {
      readonly id: string;
      readonly description: string;
      readonly type: string;
      readonly status: "pending" | "running" | "waiting" | "idle" | "completed" | "failed" | "killed";
      readonly parentId?: string;
      readonly spawnedBy?: string;
      readonly name?: string;
  }
  export interface ExtensionAgent {
      list(): Promise<readonly AgentInfo[]>;
      spawn(spec: AgentSpawnSpec): Promise<AgentSpawnResult>;
  }
  export interface ExtensionCommands {
      register(spec: ExtensionCommandSpec): Promise<{
          readonly command: string;
      }>;
      list(): Promise<readonly ExtensionCommandItem[]>;
  }
  export interface ExtensionContext {
      readonly agent: ExtensionAgent;
      readonly command: ExtensionCommands;
      readonly model: ExtensionModel;
      readonly plugin: {
          readonly id: string;
          readonly version: string;
      };
      readonly session: ExtensionSession;
      readonly mcp: {
          call(server: string, tool: string, args?: Json, opts?: McpCallOptions): Promise<McpResult>;
      };
      readonly http: ExtensionHttp;
      readonly store: ExtensionStore;
      readonly state: PluginState;
      readonly clock: ExtensionClock;
      readonly ui: ExtensionUi;
      readonly prompt: ExtensionPrompt;
      readonly theme: ExtensionTheme;
  }
  export interface ModelCompleteRequest {
      readonly model: string;
      readonly prompt: string;
      readonly system?: string;
      readonly maxTokens?: number;
      readonly timeoutMs?: number;
      readonly signal?: AbortSignal;
  }
  export type ModelCompleteReason = "empty-reply" | "timeout" | "aborted" | "model-unavailable" | "provider-error";
  export type ModelCompleteResult = {
      readonly isAnswered: true;
      readonly text: string;
      readonly usage?: ModelUsage;
  } | {
      readonly isAnswered: false;
      readonly reason: ModelCompleteReason;
      readonly usage?: ModelUsage;
  };
  export interface ExtensionModel {
      complete(request: ModelCompleteRequest): Promise<ModelCompleteResult>;
  }
  export interface StateFieldSpec<T extends Json = Json> {
      readonly default: T;
  }
  export type StateSpec = {
      readonly [key: string]: StateFieldSpec;
  };
  export type WidenState<T> = T extends string ? string : T extends number ? number : T extends boolean ? boolean : T extends readonly (infer U)[] ? WidenState<U>[] : T extends object ? {
      [K in keyof T]: WidenState<T[K]>;
  } : T;
  export type StateValue<F> = F extends StateFieldSpec<infer T> ? WidenState<T> : never;
  export interface StateDeclaration<S extends StateSpec = StateSpec> {
      readonly spec: S;
  }
  export interface ExtensionStateRegistry {
  }
  export type RegisteredStateSpec = ExtensionStateRegistry extends {
      readonly spec: infer S extends StateSpec;
  } ? S : StateSpec;
  export interface TypedPluginState<S extends StateSpec> {
      get<K extends keyof S & string>(key: K): StateValue<S[K]>;
      set<K extends keyof S & string>(key: K, value: StateValue<S[K]>): Promise<void>;
      update<K extends keyof S & string>(key: K, fn: (value: StateValue<S[K]>) => StateValue<S[K]>): Promise<void>;
  }
  export interface UntypedPluginState {
      get(key: string): Json | undefined;
      set(key: string, value: Json): Promise<void>;
      update(key: string, fn: (value: Json | undefined) => Json): Promise<void>;
  }
  export type PluginState<S extends StateSpec = RegisteredStateSpec> = string extends keyof S ? UntypedPluginState : TypedPluginState<S>;
  export function defineState<const S extends StateSpec>(spec: S): StateDeclaration<S>;
  type EXTENSION_ERROR_CODES = readonly [
      "ARGUMENT_INVALID", "HOOK_MODULES_INVALID", "HOOK_MODULE_EXPORT_INVALID",
      "HOOK_MODULES_UNSUPPORTED_FORMAT", "MODS_NOT_SUPPORTED_YET", "EXTENSION_PACKAGE_INVALID",
      "EXTENSION_PACKAGE_SKIPPED", "EXTENSION_NAME_MISMATCH", "EXTENSION_EVENT_UNSUPPORTED",
      "EXTENSION_MATCHER_INVALID", "EXTENSION_DUPLICATE_ENTRY",
      "EXTENSION_REGISTER_SHAPE_INVALID", "EXTENSION_REGISTER_FAILED",
      "EXTENSION_ENTRY_MISMATCH", "EXTENSION_CALL_SHAPE_INVALID",
      "EXTENSION_COMMAND_NAME_INVALID", "EXTENSION_STATE_SHAPE_INVALID",
      "EXTENSION_RENDER_SIDE_EFFECT", "EXTENSION_SHADOWING", "CALL_NOT_DECLARED",
      "EXTENSION_IMPORT_FORBIDDEN", "EXTENSION_COMPILE_FAILED", "EXTENSION_PREVIEW_NOT_ACTIVE",
      "EXTENSION_NAME_RESERVED", "EXTENSION_DISABLED", "STATE_WRITE_IN_RENDER",
      "PERMISSION_REQUIRED", "PERMISSION_DENIED", "CANCELLED", "PROMPT_READ_UNAVAILABLE",
      "AGENT_CONCURRENCY_LIMIT", "AGENT_UNKNOWN_TYPE", "AGENT_START_FAILED",
      "MCP_SERVER_AMBIGUOUS", "MCP_CALL_RATE_LIMITED", "HTTP_FETCH_RATE_LIMITED",
      "HTTP_FETCH_FAILED", "HTTP_FETCH_TIMEOUT", "HTTP_RESPONSE_TOO_LARGE",
      "GESTURE_QUEUE_FULL", "EXTENSION_CANDIDATE_DRIFTED", "EXTENSION_CORE_PROPS_INVALID",
      "INVOCATION_SETTLED", "ACTIVATION_RETIRED", "VIEW_LEASE_HELD", "EXTENSION_NEXT_TWICE",
      "EXTENSION_ROWS_INVALID", "THEME_PALETTE_REJECTED", "EXTENSION_SVG_REFUSED",
      "COMMAND_NAME_RESERVED", "COMMAND_NAME_TAKEN", "COMMAND_LIMIT_REACHED", "COMMAND_PAUSED",
      "COMMAND_RETIRED", "COMMAND_ANSWER_INVALID", "COMMAND_TIMEOUT", "COMMAND_UNHANDLED",
      "COMMAND_FAILED", "COMMAND_TEXT_TRUNCATED", "EXTENSION_ISLAND_MODULE_NOT_LITERAL",
      "EXTENSION_ISLAND_MODULE_NOT_RELATIVE", "EXTENSION_ISLAND_MODULE_OUTSIDE_PACKAGE",
      "EXTENSION_ISLAND_MODULE_NOT_FOUND", "EXTENSION_ISLAND_FILE_TOO_LARGE",
      "EXTENSION_ISLAND_BUNDLE_TOO_LARGE", "EXTENSION_ISLAND_FORBIDDEN_IMPORT",
      "EXTENSION_ISLAND_EXPORT_INVALID", "EXTENSION_ISLAND_FORGED",
      "EXTENSION_ISLAND_DUPLICATE_KEY", "EXTENSION_ISLAND_PROPS_INVALID"
    ];
  export type ExtensionErrorCode = (EXTENSION_ERROR_CODES)[number];
  export type ElementCallback<Args extends unknown[] = [
  ]> = (...args: Args) => void | Promise<unknown>;
  type ElementKey = string | number;
  type RenderChild = RenderNode | RenderTree | number | boolean | null | undefined;
  type RenderChildren = RenderChild | readonly RenderChildren[];
  export type PortalAnchor = "site" | RenderChildren;
  type TextChild = string | number | boolean | null | undefined;
  type TextChildren = TextChild | readonly TextChildren[];
  export interface BoxProps extends BoxPresentationProps {
      readonly key?: ElementKey;
      readonly children?: RenderChildren;
  }
  export interface TextProps extends TextPresentationProps {
      readonly key?: ElementKey;
      readonly children?: TextChildren;
  }
  export interface MarkdownProps extends MarkdownPresentationProps {
      readonly key?: ElementKey;
  }
  export interface CodeProps extends CodePresentationProps {
      readonly key?: ElementKey;
  }
  export interface TagProps extends TagPresentationProps {
      readonly key?: ElementKey;
  }
  export interface ButtonProps extends ButtonPresentationProps {
      readonly key?: ElementKey;
      readonly onPress?: ElementCallback;
  }
  export interface InputProps extends InputPresentationProps {
      readonly key?: ElementKey;
      readonly onInput?: ElementCallback<[
          value: string
      ]>;
      readonly onSubmit?: ElementCallback<[
          value: string
      ]>;
  }
  export interface SelectProps extends SelectPresentationProps {
      readonly key?: ElementKey;
      readonly onSelect?: ElementCallback<[
          value: string
      ]>;
  }
  export interface SwitchProps extends SwitchPresentationProps {
      readonly key?: ElementKey;
      readonly onChange?: ElementCallback<[
          checked: boolean
      ]>;
  }
  export interface SpinnerProps extends SpinnerPresentationProps {
      readonly key?: ElementKey;
  }
  export interface ProgressProps extends ProgressPresentationProps {
      readonly key?: ElementKey;
  }
  export interface LinkProps extends LinkPresentationProps {
      readonly key?: ElementKey;
      readonly children?: TextChildren;
  }
  export interface SvgProps extends SvgPresentationProps {
      readonly key?: ElementKey;
  }
  export interface IslandProps {
      readonly key: string;
      readonly module: string;
      readonly props?: Readonly<Record<string, Json>>;
      readonly width?: number | PercentWidth;
      readonly height?: number | PercentWidth;
      readonly grow?: boolean;
  }
  export type IslandElements = {
      readonly [N in IslandElementName]: (props: ElementPropsMap[N]) => RenderCatalogElement;
  };
  export interface IslandSurface<S = unknown> {
      readonly elements: IslandElements;
      readonly state: S | undefined;
      readonly columns: number;
      readonly rows: number;
      setState(next: S): void;
      every(ms: number, fn: () => void | Promise<unknown>): () => void;
      onPointer(fn: (event: IslandPointerEvent) => void | Promise<unknown>): () => void;
      onKey(fn: (event: IslandKeyEvent) => void | Promise<unknown>): () => void;
      post(data: Json): void;
  }
  export interface ElementPropsMap {
      Box: BoxProps;
      Text: TextProps;
      Markdown: MarkdownProps;
      Code: CodeProps;
      Tag: TagProps;
      Button: ButtonProps;
      Input: InputProps;
      Select: SelectProps;
      Switch: SwitchProps;
      Spinner: SpinnerProps;
      Progress: ProgressProps;
      Link: LinkProps;
      Svg: SvgProps;
      Island: IslandProps;
  }
  export type ExtensionSurface = "desktop" | "web" | "tui";
  export type AbovePromptSiteProps = Readonly<Record<string, never>>;
  export type PaneSiteProps = Readonly<Record<string, never>>;
  type SiteEntry<P, R> = {
      props: P;
      result: R;
  };
  type IslandSiteEntry<P, R> = {
      props: P;
      result: R;
      readonly islands: true;
  };
  export interface ExtensionSites {
      "above-prompt": IslandSiteEntry<AbovePromptSiteProps, "band">;
      "above-prompt-list": SiteEntry<AbovePromptListSiteProps, "band">;
      floating: IslandSiteEntry<FloatingSiteProps, "band">;
      "floating-list": SiteEntry<FloatingListSiteProps, "band">;
      backdrop: SiteEntry<BackdropSiteProps, "band">;
      pane: IslandSiteEntry<PaneSiteProps, "pane">;
      spinner: IslandSiteEntry<SpinnerSiteProps, "host">;
      "user-message": IslandSiteEntry<UserMessageSiteProps, "host">;
      "assistant-message": IslandSiteEntry<AssistantMessageSiteProps, "host">;
      "tool-use": IslandSiteEntry<ToolUseSiteProps, "host">;
      "tool-result": IslandSiteEntry<ToolResultSiteProps, "host">;
      "tool-group": IslandSiteEntry<ToolGroupSiteProps, "host">;
  }
  export type ExtensionSlot = keyof ExtensionSites;
  export type BandSite = {
      [S in ExtensionSlot]: ExtensionSites[S]["result"] extends "band" ? S : never;
  }[ExtensionSlot];
  export type HostRenderSite = {
      [S in ExtensionSlot]: ExtensionSites[S]["result"] extends "host" ? S : never;
  }[ExtensionSlot];
  export type UiRenderSite = BandSite;
  export type SiteProps<S extends ExtensionSlot> = ExtensionSites[S]["props"];
  export type SlotEvent<S extends ExtensionSlot = ExtensionSlot> = S extends ExtensionSlot ? {
      readonly slot: S;
      readonly key: string;
      readonly surface: ExtensionSurface;
      readonly props: Readonly<SiteProps<S>>;
  } : never;
  export interface AbovePromptRenderOptions {
      readonly frameless?: boolean;
      readonly overlay?: boolean;
  }
  export type UiRenderMatcher<S extends UiRenderSite = UiRenderSite> = S extends "above-prompt" ? {
      readonly site: S;
  } & AbovePromptRenderOptions : S extends UiRenderSite ? {
      readonly site: S;
  } : never;
  export type UiRenderEvent<S extends UiRenderSite = UiRenderSite> = S extends "backdrop" ? {
      readonly site: S;
      readonly props: BackdropSiteProps;
  } : S extends "above-prompt-list" ? {
      readonly site: S;
      readonly props: AbovePromptListSiteProps;
  } : S extends "floating-list" ? {
      readonly site: S;
      readonly props: FloatingListSiteProps;
  } : {
      readonly site: S;
  };
  export type UiDrawing = RenderTree | null | undefined;
  export type UiRenderNext<S extends UiRenderSite = UiRenderSite> = (e?: UiRenderEvent<S>) => Promise<RenderTree>;
  export type UiRenderHook<S extends UiRenderSite = UiRenderSite> = (ctx: ExtensionContext, e: UiRenderEvent<S>, next: UiRenderNext<S>) => UiDrawing | Promise<UiDrawing>;
  export interface PaneRenderMatcher {
      readonly site: "pane";
      readonly id?: string;
  }
  export interface PaneRenderEvent {
      readonly site: "pane";
      readonly id: string;
  }
  export type PaneRenderHook = (ctx: ExtensionContext, e: PaneRenderEvent, next: () => Promise<RenderTree>) => UiDrawing | Promise<UiDrawing>;
  export type HostRenderMatcher<S extends HostRenderSite = HostRenderSite> = S extends "spinner" ? {
      readonly site: S;
      readonly mode?: SpinnerMode;
  } : S extends "tool-use" | "tool-result" ? {
      readonly site: S;
      readonly tool?: string;
      readonly server?: string;
  } : {
      readonly site: S;
  };
  export interface HostRenderEvent<S extends HostRenderSite = HostRenderSite> {
      readonly site: S;
      readonly key: string;
      readonly props: Readonly<SiteProps<S>>;
  }
  export type HostRenderNext<S extends HostRenderSite = HostRenderSite> = (e?: HostRenderEvent<S>) => Promise<RenderTree>;
  export type HostRenderHook<S extends HostRenderSite = HostRenderSite> = (ctx: ExtensionContext, e: HostRenderEvent<S>, next: HostRenderNext<S>) => UiDrawing | Promise<UiDrawing>;
  export interface ToolMatcher {
      readonly tool?: string;
      readonly server?: string;
  }
  interface ObserveEnvelope {
      readonly sessionId: string;
      readonly turnId: string;
      readonly agentId?: string;
  }
  export interface PromptAttachment {
      readonly kind: string;
      readonly name?: string;
  }
  export interface TurnStartEvent extends ObserveEnvelope {
      readonly startedAt: number;
      readonly prompt?: {
          readonly text: string;
          readonly attachments?: readonly PromptAttachment[];
      };
  }
  export interface TurnCompleteEvent extends ObserveEnvelope {
      readonly status: "completed" | "aborted" | "error";
      readonly durationMs: number;
      readonly usage?: ModelUsage;
      readonly answer?: string;
      readonly answerTruncated?: true;
      readonly reason?: "answer" | "aborted" | "refusal" | "error";
  }
  export interface ToolCallEvent extends ObserveEnvelope {
      readonly toolCallId: string;
      readonly toolName: string;
      readonly server?: string;
      readonly startedAt: number;
      readonly input?: Json;
  }
  export interface ToolResultEvent extends ObserveEnvelope {
      readonly toolCallId: string;
      readonly toolName: string;
      readonly status: "ok" | "error" | "denied";
      readonly durationMs: number;
      readonly output?: {
          readonly text?: string;
          readonly result?: Json;
      };
  }
  export interface SessionMeasureEvent {
      readonly sessionId: string;
      readonly context: SessionUsage["context"];
      readonly totals?: SessionUsage["totals"];
      readonly rateLimits: readonly never[];
      readonly changed: readonly ("context" | "totals")[];
  }
  export interface SessionStartEvent {
      readonly cwd: string;
  }
  export interface UiCloseEvent {
      readonly sessionId: string;
      readonly id: string;
  }
  export interface UiCloseMatcher {
      readonly id?: string;
  }
  export interface CommandRunEvent {
      readonly sessionId: string;
      readonly command: string;
      readonly args: string;
  }
  export interface CommandRunMatcher {
      readonly command: string;
  }
  export interface CommandRunResult {
      readonly text?: string;
  }
  export type IslandSite = {
      [S in ExtensionSlot]: ExtensionSites[S] extends {
          readonly islands: true;
      } ? S : never;
  }[ExtensionSlot];
  export interface UiMessageEvent {
      readonly sessionId: string;
      readonly site: IslandSite;
      readonly id?: string;
      readonly key?: string;
      readonly element: string;
      readonly module: string;
      readonly data: Json;
  }
  export interface UiMessageMatcher {
      readonly element?: string;
  }
  export interface UiMessageResult {
      readonly props?: Readonly<Record<string, Json>>;
  }
  export type UiFaultPhase = "load" | "render" | "run";
  export interface UiFaultEvent {
      readonly sessionId: string;
      readonly site: IslandSite;
      readonly id?: string;
      readonly key?: string;
      readonly element: string;
      readonly module: string;
      readonly phase: UiFaultPhase;
      readonly reason: string;
  }
  export interface UiFaultMatcher {
      readonly element?: string;
  }
  export interface ExtensionObserveEvents {
      "session.start": {
          event: SessionStartEvent;
          matcher: never;
      };
      "turn.start": {
          event: TurnStartEvent;
          matcher: never;
      };
      "turn.complete": {
          event: TurnCompleteEvent;
          matcher: never;
      };
      "tool.call": {
          event: ToolCallEvent;
          matcher: ToolMatcher;
      };
      "tool.result": {
          event: ToolResultEvent;
          matcher: ToolMatcher;
      };
      "session.measure": {
          event: SessionMeasureEvent;
          matcher: never;
      };
      "ui.close": {
          event: UiCloseEvent;
          matcher: UiCloseMatcher;
      };
      "command.run": {
          event: CommandRunEvent;
          matcher: CommandRunMatcher;
          result: CommandRunResult;
      };
      "ui.message": {
          event: UiMessageEvent;
          matcher: UiMessageMatcher;
          result: UiMessageResult;
      };
      "ui.fault": {
          event: UiFaultEvent;
          matcher: UiFaultMatcher;
      };
  }
  export type ObserveEventName = keyof ExtensionObserveEvents;
  export type ObserveEvent<E extends ObserveEventName> = Readonly<ExtensionObserveEvents[E]["event"]>;
  type ObserveEventsWithMatcher = {
      [E in ObserveEventName]: [
          ExtensionObserveEvents[E]["matcher"]
      ] extends [
          never
      ] ? never : E;
  }[ObserveEventName];
  type ObserveEventsWithoutRequiredMatcher = {
      [E in ObserveEventName]: [
          ExtensionObserveEvents[E]["matcher"]
      ] extends [
          never
      ] ? E : Record<string, never> extends ExtensionObserveEvents[E]["matcher"] ? E : never;
  }[ObserveEventName];
  type ObserveHookReturn<E extends ObserveEventName> = ExtensionObserveEvents[E] extends {
      readonly result: infer R;
  } ? R | void | Promise<R | void> : void | Promise<unknown>;
  export type ObserveHook<E extends ObserveEventName> = (ctx: ExtensionContext, e: ObserveEvent<E>) => ObserveHookReturn<E>;
  export interface On {
      <S extends UiRenderSite>(event: "ui.render", matcher: UiRenderMatcher<S>, hook: UiRenderHook<S>): void;
      (event: "ui.render", matcher: PaneRenderMatcher, hook: PaneRenderHook): void;
      <S extends HostRenderSite>(event: "ui.render", matcher: HostRenderMatcher<S>, hook: HostRenderHook<S>): void;
      <E extends ObserveEventsWithoutRequiredMatcher>(event: E, hook: ObserveHook<E>): void;
      <E extends ObserveEventsWithMatcher>(event: E, matcher: ExtensionObserveEvents[E]["matcher"], hook: ObserveHook<E>): void;
  }
  export type Register = (on: On, options?: Readonly<Record<string, never>>) => void;
  export { Disposable$1 as Disposable, };
  export {};
}
declare module '@minimax/mcode-plugin-extension/ui' {
  import { AlignSelfValue, BaseHoverProps, BoxAlign, BoxDirection, BoxHoverProps, BoxJustify, BoxProps, ButtonProps, ButtonRole, ButtonVariant, CodeProps, CommonLayoutProps, CommonStyleProps, DimensionValue, DisplayValue, ElementCallback, ElementName, ElementPropsMap, Handle, HoverDisplay, ICON_NAMES, Icon, IconName, InputProps, IslandElements, IslandKeyEvent, IslandPointerEvent, IslandProps, IslandSurface, Json, LinkProps, MarkdownProps, OffsetValue, OpacityValue, PortalAnchor, PortalTarget, PortalValue, PositionValue, ProgressProps, RadiusToken, RenderCatalogElement, RenderElement, RenderHostNode, RenderNode, RenderTree, SelectOption, SelectProps, SignedPercent, SizeToken, SpacingToken, SpinnerProps, SvgProps, SwitchProps, TagProps, TextHoverProps, TextProps, ToneToken, VisibilityValue, WeightToken, ZIndexValue } from '@minimax/mcode-plugin-extension';
  export { AlignSelfValue, BaseHoverProps, BoxHoverProps, BoxProps, ButtonProps, CodeProps, CommonLayoutProps, CommonStyleProps, DimensionValue, DisplayValue, ElementCallback, ICON_NAMES, Icon, IconName, InputProps, IslandElements, IslandKeyEvent, IslandPointerEvent, IslandProps, IslandSurface, LinkProps, MarkdownProps, OffsetValue, OpacityValue, PortalAnchor, PortalTarget, PortalValue, PositionValue, ProgressProps, SelectOption, SelectProps, SignedPercent, SpinnerProps, SvgProps, SwitchProps, TagProps, TextHoverProps, TextProps, VisibilityValue, ZIndexValue };
  export type IslandElementName = Exclude<ElementName, "Island">;
  export type AuthorSite = "above-prompt" | "above-prompt-list" | "backdrop" | "pane" | "floating" | "floating-list" | "spinner" | "user-message" | "assistant-message" | "tool-use" | "tool-result" | "tool-group";
  export const SITE_ELEMENTS: Readonly<Record<AuthorSite, readonly ElementName[]>>;
  type RenderChild = RenderNode | RenderTree | number | boolean | null | undefined;
  type RenderChildren = RenderChild | readonly RenderChildren[];
  export const Box: (props: BoxProps) => RenderCatalogElement, Text: (props: TextProps) => RenderCatalogElement, Markdown: (props: MarkdownProps) => RenderCatalogElement, Code: (props: CodeProps) => RenderCatalogElement, Tag: (props: TagProps) => RenderCatalogElement, Button: (props: ButtonProps) => RenderCatalogElement, Input: (props: InputProps) => RenderCatalogElement, Select: (props: SelectProps) => RenderCatalogElement, Switch: (props: SwitchProps) => RenderCatalogElement, Spinner: (props: SpinnerProps) => RenderCatalogElement, Progress: (props: ProgressProps) => RenderCatalogElement, Link: (props: LinkProps) => RenderCatalogElement, Svg: (props: SvgProps) => RenderCatalogElement, Island: (props: IslandProps) => RenderCatalogElement, createPortal: (children?: RenderChildren, anchor?: PortalAnchor) => RenderCatalogElement | null;
  export {};
}
declare module '@minimax/mcode-plugin-extension/jsx-runtime' {
  import { AlignSelfValue, BaseHoverProps, BoxAlign, BoxDirection, BoxHoverProps, BoxJustify, BoxProps, ButtonProps, ButtonRole, ButtonVariant, CodeProps, CommonLayoutProps, CommonStyleProps, DimensionValue, DisplayValue, ElementCallback, ElementName, ElementPropsMap, Handle, HoverDisplay, InputProps, IslandProps, Json, LinkProps, MarkdownProps, OffsetValue, OpacityValue, PortalTarget, PortalValue, PositionValue, ProgressProps, RadiusToken, RenderCatalogElement, RenderElement, RenderHostNode, RenderNode, RenderTree, SelectOption, SelectProps, SignedPercent, SizeToken, SpacingToken, SpinnerProps, SvgProps, SwitchProps, TagProps, TextHoverProps, TextProps, ToneToken, VisibilityValue, WeightToken, ZIndexValue } from '@minimax/mcode-plugin-extension';
  type ICON_NAMES = typeof import('@minimax/mcode-plugin-extension').ICON_NAMES;
  type CatalogIntrinsicElements = {
      [N in ElementName]: ElementPropsMap[N];
  };
  type Element = RenderTree;
  interface ElementChildrenAttribute {
      children: unknown;
  }
  interface IntrinsicAttributes {
      key?: string | number;
  }
  interface IntrinsicElements extends CatalogIntrinsicElements {
  }
  type JsxElementType = ElementName | ((props: never) => RenderTree);
  export const jsx: (type: JsxElementType, props: Readonly<Record<string, unknown>> | null, key?: string | number) => RenderTree, jsxs: (type: JsxElementType, props: Readonly<Record<string, unknown>> | null, key?: string | number) => RenderTree, Fragment: (props: {
      readonly children?: unknown;
  }) => RenderNode[];
  namespace JSX {
      export { Element, ElementChildrenAttribute, IntrinsicAttributes, IntrinsicElements };
  }
  export { JSX, };
  export {};
}
declare module '@minimax/mcode-plugin-extension/jsx-dev-runtime' {
  import { AlignSelfValue, BaseHoverProps, BoxAlign, BoxDirection, BoxHoverProps, BoxJustify, BoxProps, ButtonProps, ButtonRole, ButtonVariant, CodeProps, CommonLayoutProps, CommonStyleProps, DimensionValue, DisplayValue, ElementCallback, ElementName, ElementPropsMap, Handle, HoverDisplay, InputProps, IslandProps, Json, LinkProps, MarkdownProps, OffsetValue, OpacityValue, PortalTarget, PortalValue, PositionValue, ProgressProps, RadiusToken, RenderCatalogElement, RenderElement, RenderHostNode, RenderNode, RenderTree, SelectOption, SelectProps, SignedPercent, SizeToken, SpacingToken, SpinnerProps, SvgProps, SwitchProps, TagProps, TextHoverProps, TextProps, ToneToken, VisibilityValue, WeightToken, ZIndexValue } from '@minimax/mcode-plugin-extension';
  import { JSX } from '@minimax/mcode-plugin-extension/jsx-runtime';
  type ICON_NAMES = typeof import('@minimax/mcode-plugin-extension').ICON_NAMES;
  type JsxElementType = ElementName | ((props: never) => RenderTree);
  export const jsx: (type: JsxElementType, props: Readonly<Record<string, unknown>> | null, key?: string | number) => RenderTree, jsxs: (type: JsxElementType, props: Readonly<Record<string, unknown>> | null, key?: string | number) => RenderTree, Fragment: (props: {
      readonly children?: unknown;
  }) => RenderNode[];
  export function jsxDEV(type: JsxElementType, props: Readonly<Record<string, unknown>> | null, key?: string | number): RenderTree;
  export { JSX, };
  export {};
}
declare module '@minimax/mcode-plugin-extension/testing' {
  import { AbovePromptListSiteProps, AbovePromptRenderOptions, AbovePromptRow, AbovePromptSiteProps, AgentInfo, AgentSpawnResult, AgentSpawnSpec, AssistantMessageSiteProps, BackdropSiteProps, BandSite, ClockCallback, CommandRunEvent, CommandRunMatcher, CommandRunResult, Disposable as Disposable$1, ElementName, ExtensionAgent, ExtensionClock, ExtensionCommandItem, ExtensionCommandSpec, ExtensionCommands, ExtensionContext, ExtensionHttp, ExtensionModel, ExtensionObserveEvents, ExtensionPrompt, ExtensionSession, ExtensionSites, ExtensionSlot, ExtensionStateRegistry, ExtensionStore, ExtensionSurface, ExtensionTheme, ExtensionThemeAnchor, ExtensionThemeAnchors, ExtensionThemeBackdrop, ExtensionThemeGlass, ExtensionThemeModeColors, ExtensionThemeSet, ExtensionUi, FloatingListSiteProps, FloatingRow, FloatingSiteProps, Handle, HostRenderEvent, HostRenderHook, HostRenderMatcher, HostRenderNext, HostRenderSite, HttpFetchInit, HttpFetchResponse, IslandKeyEvent, IslandPointerEvent, IslandSite, Json, McpCallOptions, McpContent, McpResult, ModelCompleteReason, ModelCompleteRequest, ModelCompleteResult, ModelUsage, ObserveEvent, ObserveEventName, ObserveHook, On, PaneOpenOptions, PaneRenderEvent, PaneRenderHook, PaneRenderMatcher, PaneSiteProps, PluginState, PromptAttachment, PromptFillMode, PromptFillReason, PromptFillResult, PromptSuggestReason, PromptSuggestResult, Register, RegisteredStateSpec, RenderCatalogElement, RenderElement, RenderHostNode, RenderNode, RenderTree, SessionContextPart, SessionContextUsage, SessionMeasureEvent, SessionStartEvent, SessionUsage, SiteProps, SlotEvent, SpinnerMode, SpinnerSiteProps, StateFieldSpec, StateSpec, StateValue, StoreChange, ToastOptions, ToolCallEvent, ToolGroupCall, ToolGroupSiteProps, ToolMatcher, ToolResultEvent, ToolResultSiteProps, ToolUseSiteProps, TurnCompleteEvent, TurnStartEvent, TypedPluginState, UiCloseEvent, UiCloseMatcher, UiDrawing, UiFaultEvent, UiFaultMatcher, UiFaultPhase, UiMessageEvent, UiMessageMatcher, UiMessageResult, UiRenderEvent, UiRenderHook, UiRenderMatcher, UiRenderNext, UiRenderSite, UntypedPluginState, UserMessageOrigin, UserMessageSiteProps, WidenState } from '@minimax/mcode-plugin-extension';
  export type TestMcpHandler = (server: string, tool: string, args: Json | undefined) => McpResult | Promise<McpResult>;
  export type TestHttpHandler = (request: {
      readonly url: string;
      readonly method: string;
      readonly headers: Readonly<Record<string, string>>;
      readonly body?: string;
  }) => TestHttpResponse | Promise<TestHttpResponse>;
  export interface TestHttpResponse {
      readonly status?: number;
      readonly headers?: Readonly<Record<string, string>>;
      readonly text?: string;
  }
  export type TestModelHandler = (request: ModelCompleteRequest) => TestModelResult | Promise<TestModelResult>;
  type TestModelResult = {
      readonly isAnswered: true;
      readonly text: string;
      readonly usage?: TestModelUsage;
  } | {
      readonly isAnswered: false;
      readonly reason: ModelCompleteReason;
      readonly usage?: TestModelUsage;
  };
  type TestModelUsage = Pick<ModelUsage, "inputTokens" | "outputTokens"> & Partial<Pick<ModelUsage, "cacheReadTokens" | "cacheWriteTokens">>;
  export interface TestComposer {
      readonly draft?: string;
      readonly suggest?: (text: string) => PromptSuggestResult;
  }
  export interface TestAgentHandlers {
      readonly list?: () => readonly AgentInfo[] | Promise<readonly AgentInfo[]>;
      readonly spawn?: (spec: AgentSpawnSpec) => AgentSpawnResult | Promise<AgentSpawnResult>;
  }
  export interface TestAgentCompletion {
      readonly agentId: string;
      readonly answer: string;
      readonly reason?: "answer" | "aborted" | "refusal" | "error";
  }
  interface MountCommon {
      readonly agent?: TestAgentHandlers;
      readonly model?: TestModelHandler;
      readonly composer?: TestComposer;
      readonly usage?: SessionUsage;
      readonly register: Register;
      readonly mcp?: TestMcpHandler;
      readonly http?: TestHttpHandler;
      readonly clock?: "fake" | "real";
      readonly state?: Readonly<Record<string, Json>>;
  }
  export type UiRenderMountOptions<S extends UiRenderSite | "pane" | HostRenderSite = UiRenderSite | "pane" | HostRenderSite> = MountCommon & {
      readonly site: S;
      readonly mods?: readonly Register[];
  } & (S extends "pane" ? {
      readonly id: string;
  } : {
      readonly id?: never;
  }) & (S extends HostRenderSite ? {
      readonly key?: string;
      readonly props: SiteProps<S>;
      readonly core?: (e: SlotEvent<S>) => RenderTree | Promise<RenderTree>;
  } : S extends "above-prompt-list" | "floating-list" ? {
      readonly props?: SiteProps<S>;
  } : {
      readonly props?: never;
  });
  export interface MountOptions<S extends ExtensionSlot = ExtensionSlot> extends MountCommon {
      readonly slot: S;
      readonly key: string;
      readonly props?: SiteProps<S>;
      readonly match?: Readonly<Record<string, string>>;
      readonly core?: (e: SlotEvent<S>) => RenderTree | Promise<RenderTree>;
      readonly mods?: readonly Register[];
  }
  export type TestEffect = {
      readonly type: "ui.toast";
      readonly plugin: string;
      readonly text: string;
  } | {
      readonly type: "ui.open";
      readonly plugin: string;
      readonly id: string;
      readonly title: string;
      readonly focus?: boolean;
  } | {
      readonly type: "ui.close";
      readonly plugin: string;
      readonly id: string;
  } | {
      readonly type: "theme.set";
      readonly plugin: string;
      readonly scene?: string;
      readonly colors?: ExtensionThemeSet["colors"];
  } | {
      readonly type: "theme.clear";
      readonly plugin: string;
  } | {
      readonly type: "prompt.fill";
      readonly plugin: string;
      readonly text: string;
      readonly mode: "replace" | "append";
  } | {
      readonly type: "agent.spawn";
      readonly plugin: string;
      readonly spec: AgentSpawnSpec;
  };
  export interface TestDiagnostic {
      readonly code: string;
      readonly message: string;
      readonly fix?: string;
      readonly plugin?: string;
  }
  export interface MountedSite<S extends ExtensionSlot = ExtensionSlot> {
      readonly slot: S;
      readonly key: string;
      tree(): RenderTree;
      state(): Readonly<Record<string, Json>>;
      readonly diagnostics: readonly TestDiagnostic[];
      readonly effects: readonly TestEffect[];
      advance(ms: number): Promise<void>;
  }
  export interface NodeQuery {
      readonly type?: ElementName | "host";
      readonly key?: string;
      readonly label?: string;
      readonly text?: string | RegExp;
  }
  export interface FoundNode {
      readonly node: RenderCatalogElement | RenderHostNode;
      readonly path: readonly number[] | string;
  }
  export type IslandTarget = string | {
      readonly plugin?: string;
      readonly key: string;
  };
  export interface WaitForOptions {
      readonly timeoutMs?: number;
  }
  export interface Matchers {
      toBe(expected: unknown): void;
      toEqual(expected: unknown): void;
      toBeTruthy(): void;
      toBeDefined(): void;
      toContain(expected: unknown): void;
      toMatch(expected: string | RegExp): void;
      readonly not: Omit<Matchers, "not">;
  }
  export type TestFunction = () => void | Promise<void>;
  export interface ExtensionTesting {
      mount<S extends UiRenderSite | "pane" | HostRenderSite>(options: UiRenderMountOptions<S>): Promise<MountedSite<S>>;
      mount<S extends ExtensionSlot>(options: MountOptions<S>): Promise<MountedSite<S>>;
      find(site: MountedSite, query: NodeQuery): FoundNode | undefined;
      findAll(site: MountedSite, query: NodeQuery): FoundNode[];
      press(site: MountedSite, target?: FoundNode | NodeQuery, value?: Json): Promise<void>;
      pointer(site: MountedSite, target: IslandTarget, event: IslandPointerEvent): Promise<void>;
      key(site: MountedSite, target: IslandTarget, event: IslandKeyEvent): Promise<void>;
      resizeIsland(site: MountedSite, target: IslandTarget, size: {
          readonly columns: number;
          readonly rows: number;
      }): Promise<void>;
      waitFor<T>(assertion: () => T | Promise<T>, options?: WaitForOptions): Promise<T>;
      completeAgent(site: MountedSite, completion: TestAgentCompletion): Promise<void>;
      listCommands(site: MountedSite): Promise<readonly ExtensionCommandItem[]>;
      runCommand(site: MountedSite, name: string, args?: string): Promise<CommandRunResult>;
      unmount(site: MountedSite): Promise<void>;
      test(name: string, fn: TestFunction): void;
      expect(actual: unknown): Matchers;
  }
  export const mount: {
      <S extends UiRenderSite | "pane" | HostRenderSite>(options: UiRenderMountOptions<S>): Promise<MountedSite<S>>;
      <S extends ExtensionSlot>(options: MountOptions<S>): Promise<MountedSite<S>>;
  }, find: (site: MountedSite, query: NodeQuery) => FoundNode | undefined, findAll: (site: MountedSite, query: NodeQuery) => FoundNode[], press: (site: MountedSite, target?: FoundNode | NodeQuery, value?: Json) => Promise<void>, pointer: (site: MountedSite, target: IslandTarget, event: IslandPointerEvent) => Promise<void>, key: (site: MountedSite, target: IslandTarget, event: IslandKeyEvent) => Promise<void>, resizeIsland: (site: MountedSite, target: IslandTarget, size: {
      readonly columns: number;
      readonly rows: number;
  }) => Promise<void>, waitFor: <T>(assertion: () => T | Promise<T>, options?: WaitForOptions) => Promise<T>, completeAgent: (site: MountedSite, completion: TestAgentCompletion) => Promise<void>, listCommands: (site: MountedSite) => Promise<readonly ExtensionCommandItem[]>, runCommand: (site: MountedSite, name: string, args?: string) => Promise<CommandRunResult>, unmount: (site: MountedSite) => Promise<void>, test: (name: string, fn: TestFunction) => void, expect: (actual: unknown) => Matchers;
  export {};
}
