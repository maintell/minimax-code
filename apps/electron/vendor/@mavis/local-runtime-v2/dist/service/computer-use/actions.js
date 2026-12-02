const ELEMENT_TOKEN_DESCRIPTION = 'The short ref shown beside the control in the latest read of this window, such as e12. Never use a numeric index or invent a ref. Omit this field for coordinate targeting.';
const CLICK_TARGETS = 'Click using either a full element_token from the latest state or x/y from that exact window screenshot. These target modes are mutually exclusive: set unused target fields to null or omit them; mixed targets are rejected before input.';
const TYPE_TEXT_NOTES = 'Type UTF-8 text into an exact field. In rich-text editors, a multi-line string may not create paragraph breaks: use separate text and Return operations, verifying the resulting blocks. A type_text_incomplete count is not a proven prefix boundary; inspect actual content before recovery.';
const SELECT_TEXT_COORDINATE_ROUTE = 'This coordinate route clicks the field before selecting; verify selection or replacement from fresh state.';
const FOCUS_COORDINATE_DESCRIPTION = 'Optional with y: focus this control before the shortcut. Use pixels from the latest exact window screenshot. Use coordinates only when a new focus click is intended; omit x/y to preserve the current caret or selection.';
const SCROLL_REGION_POINT = 'With y, use a point inside the visible scroll region in the latest exact window screenshot. Omit element_token for this route. Use it when an element center is outside the viewport';
const MACOS_FOREGROUND_GATE = "On macOS, foreground delivery is accepted only after the driver refused background input on this app's window in this session.";
const APP_ACTIVATE_TARGET = 'Use pid from app_list/launch; optionally pass a fresh window_ref to activate one exact existing window. After activation, list windows and read state: activation alone does not prove a closed window reopened. Do not use Cmd+Tab as a substitute.';
const APP_STATE_INTRO = 'Inspect one exact application window and return its AX/UIA state plus screenshot.';
const APP_STATE_NOTES = "Each row of a control shows a short ref such as e12: pass it as element_token to act on that control; it stays valid across reads of this window. Omit x/y for element actions; omit element_token for coordinate actions. For a known target such as Search, pass query to return matching semantic nodes and their refs without reading a large unrelated tree. An action on a window you already read reports what changed in it, and an action at x/y also returns a fresh screenshot of its window, so read again only when you need more than that. ax_selected describes selection, not keyboard focus or a checkbox/radio's checked value; for value controls inspect ax_value and the rendered UI. Without an explicit focus observation, focus is unknown. AX control frames are not verified screenshot coordinates: for pixel actions, locate the control in a fresh screenshot. Use only a fresh exact window_ref; if the result is degraded, follow its recovery guidance and do not substitute another same-process window.";
const SET_VALUE_INTRO = 'Set the native value of an accessible control in an exact window.';
const SET_VALUE_NOTES = 'A visible value change does not prove the application input handler ran; verify dependent UI such as search results. If it does not update, select the existing text and use computer_type instead of repeating set_value. This is an accessibility-only operation; native set_value has no delivery_mode or foreground fallback. If it cannot change this control, inspect fresh state and use computer_type with an explicitly supported delivery mode.';
export const ACTIONS = [
    [
        'computer_app_list',
        'Find running or installed desktop applications. For a specific app pass name; matching installed-but-not-running apps include their bundle_id so you can call computer_app_launch directly. An unfiltered summary may list only running apps. Prefer the returned bundle_id for an unambiguous launch.',
        'app_list',
        {
            name: {
                type: 'string',
                description: 'Case-insensitive app name or bundle ID substring. If a localized name has no matches, try the English application name. Omit or use empty string for the default inventory.',
            },
            scope: {
                type: 'string',
                enum: ['running', 'installed', 'all'],
                description: 'Without name only. running (default): the native summary of running apps. installed: installed apps that are not running; all: every app. installed and all are listed one page at a time.',
            },
            offset: {
                type: 'integer',
                minimum: 0,
                description: 'First app of the page for scope installed or all; default 0.',
            },
            limit: {
                type: 'integer',
                minimum: 1,
                maximum: 200,
                description: 'Apps per page for scope installed or all; default 50.',
            },
        },
    ],
    [
        'computer_window_list',
        'List exact native windows owned by one running application process. Each window has a short window_ref such as w1 that stays valid for this session; pass it as window_ref to the other tools. Select a specific window_ref from this fresh result; on_current_space describes Space membership and is_on_screen is not a reliable frontmost/visibility signal.',
        'window_list',
        { pid: { type: 'integer', minimum: 1 } },
    ],
    [
        'computer_display_list',
        'Read the current connected displays, including primary/internal flags, logical desktop bounds, work areas, scale factors and current cursor coordinates/display_id. Cursor coordinates also use electron_dip, not screenshot pixels. Resolution does not establish display position. Only combine these bounds with native window coordinates when matches_native_window_coordinates is true; screenshot pixels are a different space.',
        'display_list',
        {},
    ],
    [
        'computer_window_set_frame',
        'Move or resize one exact window using desktop coordinates from computer_window_list, not screenshot pixels. For moving between displays first read computer_display_list and use a compatible destination work_area. For a move, OMIT width and height: the host preserves the current window dimensions. Provide dimensions only when the user requests resizing. Native geometry readback reports the effect; refresh window_list and app_state afterward. This does not imply that desktop screenshots can capture secondary displays.',
        'window_set_frame',
        {
            pid: { type: 'integer', minimum: 1 },
            window_ref: { type: 'string' },
            x: { type: 'number' },
            y: { type: 'number' },
            width: {
                type: 'number',
                minimum: 1,
                description: 'Optional resize width; omit to preserve the current width.',
            },
            height: {
                type: 'number',
                minimum: 1,
                description: 'Optional resize height; omit to preserve the current height.',
            },
        },
    ],
    [
        'computer_desktop_state',
        'Inspect the primary display and return its screenshot. Use this for system launcher recovery when no actionable application window exists; this facade intentionally pins desktop capture to the CUA driver primary display on multi-display systems.',
        'desktop_state',
        {},
    ],
    [
        'computer_app_launch',
        'Launch a desktop application in the background. Prefer bundle_id from computer_app_list; launch does not foreground an existing window, so use an exact window_ref and supported background actions for interaction. Before foreground recovery, tell the user which app will take focus and why; then proceed without extra confirmation unless the user requires background-only.',
        'app_launch',
        {
            name: { type: 'string' },
            bundle_id: { type: 'string' },
            launch_path: {
                type: 'string',
                description: 'Windows only: copy the exact launch_path from computer_app_list for a registered desktop application. Do not invent an executable path. For packaged apps prefer their observed AUMID in bundle_id. Omit on macOS.',
            },
            urls: {
                type: 'array',
                items: { type: 'string' },
                description: 'On macOS, open the requested document or URL in this application; for a local document use its file:// URL and inspect the returned window. An application with no window comes to the front when it opens a document: when a launch returns no window, open one first with the New Window shortcut through computer_key addressed by pid alone, and never create a file only to obtain a window. On Windows the native urls route uses the system URL handler and does not guarantee the specified application: use that application’s observed Open dialog for a document instead.',
            },
        },
    ],
    [
        'computer_app_activate',
        `Persistently activate a running app. This steals foreground from the user and leaves it there, and can switch the user to another desktop Space. Background windows covered by other windows do not need activation: observation and background input reach them directly. On macOS activation is accepted only after the driver refused background input on an exact window of this app in this session. Tell the user which app will take focus and why. ${APP_ACTIVATE_TARGET}`,
        'app_activate',
        { pid: { type: 'integer', minimum: 1 }, window_ref: { type: 'string' } },
    ],
    [
        'computer_app_state',
        `${APP_STATE_INTRO} The screenshot captures the exact window even when other windows cover it, so an occluded window does not need activation. Shell screen captures such as screencapture -R show whatever is on top of the screen, not this window; never use them to judge the target. ${APP_STATE_NOTES}`,
        'app_state',
        {
            pid: { type: 'integer' },
            window_ref: { type: 'string' },
            include_screenshot: {
                type: 'boolean',
                description: 'Default false: AX state is sufficient for semantic controls. Set true when you need visual inspection or screenshot coordinates. This captures the exact window; separately rendered menus or popups may be absent. Use desktop_state or inspect the popup window itself to verify those surfaces.',
            },
            max_elements: {
                type: 'integer',
                minimum: 1,
                description: 'Normally OMIT: native default is designed for ordinary observations. This counts visited nodes, not returned elements. Use to widen an explicitly truncated tree; lowering it may hide visible controls. Do not infer absence from truncation.',
            },
            max_depth: {
                type: 'integer',
                minimum: 1,
                description: 'Normally OMIT, including with query. Lowering the native tree depth can hide nested visible controls; only change it for a demonstrated observation need.',
            },
            query: {
                type: 'string',
                description: 'Optional case-insensitive semantic text filter for the target control; use the displayed UI language. Omit to inspect the full window. For unnamed window buttons, inspect with include_screenshot:true and match the Window-level AXButton controls summary to the screenshot instead of repeatedly querying Close.',
            },
        },
    ],
    [
        'computer_click',
        `${CLICK_TARGETS} Background delivery is the default. Prefer a supported semantic action from the observed element; otherwise escalate in order: background element_token, then background x/y on the same exact window, then foreground delivery; move on only after the previous route is refused or verified ineffective. Before foreground delivery, tell the user which app will take focus and why, without asking for additional confirmation. Respect an explicit background-only constraint and verify prior effects before retrying. Verify the resulting UI. When pressing a popup/select button returns its options, choose one with computer_set_value on the same element_token, with value set to the option title. ${MACOS_FOREGROUND_GATE}`,
        'click',
        {
            scope: {
                type: 'string',
                enum: ['window', 'desktop'],
                description: 'Default window. desktop targets the primary display for visible desktop interaction or recovery from verified window-input no-ops. Desktop input is foreground input: it moves the real cursor and acts on whatever is frontmost, so use it only after window-scoped routes fail, with the same foreground notice. Omit pid, window_ref and element_token. Inspect computer_desktop_state first and establish the intended foreground control before desktop keys or typing.',
            },
            pid: { type: 'integer' },
            window_ref: { type: 'string' },
            x: {
                type: 'number',
                description: 'X in pixels of the original latest screenshot, relative to that exact window (or primary desktop for desktop scope). Use the reported screenshot dimensions; do not use logical display points or absolute AX frame coordinates.',
            },
            y: {
                type: 'number',
                description: 'Y in pixels of the original latest screenshot, using the same coordinate space as x.',
            },
            element_token: {
                type: 'string',
                description: ELEMENT_TOKEN_DESCRIPTION,
            },
            action: {
                type: 'string',
                enum: ['auto', 'press', 'show_menu', 'pick', 'confirm', 'cancel', 'open'],
                description: 'Use auto for ordinary element or coordinate clicks (equivalent to omitting action). Other values explicitly select a macOS AX action matching an action advertised by the observed element (AXConfirm/confirm -> confirm; AXShowMenu/showmenu -> show_menu; AXPress/press -> press). Only non-auto actions require element_token, left button and a single click. Use auto or omit action for coordinate clicks or double clicks. This does not synthesize a keyboard shortcut or guarantee an application effect; inspect fresh state afterward.',
            },
            button: { type: 'string' },
            click_count: { type: 'integer' },
            delivery_mode: { type: 'string', enum: ['background', 'foreground'] },
        },
    ],
    [
        'computer_drag',
        'Drag within an exact application window using coordinates from its fresh screenshot. On macOS default to delivery_mode:"foreground" unless the active host explicitly reports background drag support. On Windows prefer supported background delivery. Before foreground input, tell the user which app will take mouse/keyboard control. Respect an explicit background-only constraint, do not repeat a refused delivery route, and verify effects before retrying.',
        'drag',
        {
            pid: { type: 'integer' },
            window_ref: { type: 'string' },
            from_x: { type: 'number' },
            from_y: { type: 'number' },
            to_x: { type: 'number' },
            to_y: { type: 'number' },
            delivery_mode: { type: 'string', enum: ['background', 'foreground'] },
        },
    ],
    [
        'computer_type',
        `${TYPE_TEXT_NOTES} Typing inserts at the caret and keeps the existing content; there is no clear option. To replace content, use computer_set_value, or computer_select_text and then type. Background delivery is the default. Escalate in order: background element_token, then background x/y on the same exact window, then foreground delivery; move on only after the previous route is refused or verified ineffective. Before foreground delivery, tell the user which app will take focus and why, without asking for additional confirmation. Respect an explicit background-only constraint and verify prior effects before retrying. ${MACOS_FOREGROUND_GATE}`,
        'type',
        {
            scope: {
                type: 'string',
                enum: ['window', 'desktop'],
                description: 'Default window. desktop targets the primary display for visible desktop interaction or recovery from verified window-input no-ops. Desktop input is foreground input: it moves the real cursor and acts on whatever is frontmost, so use it only after window-scoped routes fail, with the same foreground notice. Omit pid, window_ref and element_token. Inspect computer_desktop_state first and establish the intended foreground control before desktop keys or typing.',
            },
            pid: { type: 'integer' },
            window_ref: { type: 'string' },
            text: { type: 'string' },
            element_token: {
                type: 'string',
                description: ELEMENT_TOKEN_DESCRIPTION,
            },
            x: {
                type: 'number',
                description: 'Optional with y and without element_token: locate the editable control using pixels from the latest exact window screenshot. This performs a real click before typing and can move the caret or collapse a selection. After establishing and verifying focus, omit x/y for continued typing or replacement of the current selection; do not repeatedly click old coordinates. Verify the resulting text and selection.',
            },
            y: {
                type: 'number',
                description: 'Screenshot-pixel Y paired with x. Use numbers, not strings.',
            },
            delivery_mode: { type: 'string', enum: ['background', 'foreground'] },
        },
    ],
    [
        'computer_set_value',
        `${SET_VALUE_INTRO} On a text field the value replaces the whole content, such as a prefilled file name; on a popup/select button the value is the title of the option to select. ${SET_VALUE_NOTES}`,
        'set_value',
        {
            pid: { type: 'integer' },
            window_ref: { type: 'string' },
            value: { type: 'string' },
            element_token: {
                type: 'string',
                description: ELEMENT_TOKEN_DESCRIPTION,
            },
        },
    ],
    [
        'computer_select_text',
        `Select all text in the observed editable field. Use its fresh element_token for background delivery. Before foreground recovery, tell the user which app will take focus and why; then proceed without extra confirmation unless the user requires background-only. If background selection is refused or verified ineffective, do not retry the same token: inspect the exact window with include_screenshot:true, then use this tool with delivery_mode:"foreground" and x/y inside that field in the original screenshot, omitting element_token. ${SELECT_TEXT_COORDINATE_ROUTE} ${MACOS_FOREGROUND_GATE}`,
        'select_text',
        {
            pid: { type: 'integer' },
            window_ref: { type: 'string' },
            element_token: {
                type: 'string',
                description: ELEMENT_TOKEN_DESCRIPTION,
            },
            x: {
                type: 'number',
                description: `Foreground only; ignored in background mode. ${FOCUS_COORDINATE_DESCRIPTION}`,
            },
            y: {
                type: 'number',
                description: 'Screenshot-pixel Y of the same observed control; supply with x.',
            },
            delivery_mode: { type: 'string', enum: ['background', 'foreground'] },
        },
    ],
    [
        'computer_key',
        `Press a key or keyboard shortcut in an exact window. Background delivery is the default: use a fresh element_token or a window-level key, and escalate to foreground delivery only after the background key is refused or verified ineffective. Before foreground delivery, tell the user which app will take focus and why, without asking for additional confirmation. Respect an explicit background-only constraint and verify prior effects before retrying. ${MACOS_FOREGROUND_GATE} On macOS, a Command shortcut addressed by pid alone, with no window_ref, reaches an application that has no window: it runs the matching enabled menu command (cmd+n for a new window or document) without activating the application. List its windows again afterwards.`,
        'key',
        {
            scope: {
                type: 'string',
                enum: ['window', 'desktop'],
                description: 'Default window. desktop targets the primary display for visible desktop interaction or recovery from verified window-input no-ops. Desktop input is foreground input: it moves the real cursor and acts on whatever is frontmost, so use it only after window-scoped routes fail, with the same foreground notice. Omit pid, window_ref and element_token. Inspect computer_desktop_state first and establish the intended foreground control before desktop keys or typing.',
            },
            pid: { type: 'integer' },
            window_ref: { type: 'string' },
            element_token: {
                type: 'string',
                minLength: 1,
                description: 'For an element-targeted key, pass the ref shown beside the control in the latest read, such as e12. For foreground coordinate targeting, omit element_token or set it to null and supply x/y instead; these are alternative target modes. Also omit it for a window-level shortcut or desktop scope. Do not use a numeric index.',
            },
            key: {
                type: 'string',
                description: 'One base key only, for example f, Return, or Escape. Put modifiers in the separate modifiers array: Cmd+F is key:"f", modifiers:["cmd"]. Do not pass cmd+f as the key name.',
            },
            modifiers: {
                type: 'array',
                items: { type: 'string', enum: ['cmd', 'win', 'shift', 'option', 'alt', 'ctrl', 'fn'] },
                description: 'Use canonical driver names: cmd (macOS), win (Windows/Meta), shift, option/alt, ctrl, or fn. Win is not Ctrl.',
            },
            x: {
                type: 'number',
                description: `Foreground only; ignored in background mode. ${FOCUS_COORDINATE_DESCRIPTION}`,
            },
            y: {
                type: 'number',
                description: 'Screenshot-pixel Y of the same observed control; supply with x.',
            },
            delivery_mode: { type: 'string', enum: ['background', 'foreground'] },
        },
    ],
    [
        'computer_scroll',
        `Scroll an exact application window or element. Background delivery is the default. Escalate in order: background element_token, then background x/y on the same exact window, then foreground delivery; move on only after the previous route is refused or verified ineffective. Before foreground delivery, tell the user which app will take focus and why, without asking for additional confirmation. Respect an explicit background-only constraint and verify prior effects before retrying. ${MACOS_FOREGROUND_GATE}`,
        'scroll',
        {
            pid: { type: 'integer' },
            window_ref: { type: 'string' },
            direction: { type: 'string', enum: ['up', 'down', 'left', 'right'] },
            by: {
                type: 'string',
                enum: ['line', 'page'],
                description: 'Scroll granularity; default line.',
            },
            amount: {
                type: 'integer',
                minimum: 1,
                maximum: 50,
                description: 'Count of wheel notches or key repetitions, NOT pixels. Default 3. Start with 1-3 and inspect the result.',
            },
            x: {
                type: 'number',
                description: `${SCROLL_REGION_POINT}; do not change to foreground merely to reuse an out-of-bounds center.`,
            },
            y: { type: 'number', description: 'Window screenshot pixel Y; supply with x.' },
            element_token: {
                type: 'string',
                description: ELEMENT_TOKEN_DESCRIPTION,
            },
            delivery_mode: { type: 'string', enum: ['background', 'foreground'] },
        },
    ],
    [
        'computer_secondary_action',
        'Invoke a native menu command by its complete observed path, for example ["File", "Save"], on an exact window. This operation manages foreground activation internally and requires a user-visible foreground notice before invocation, even if it restores the prior app afterward; respect an explicit background-only constraint. On an unverified-focus error, stop and inspect the actual desktop; do not retry with delivery_mode or another element token.',
        'secondary_action',
        {
            pid: { type: 'integer' },
            window_ref: { type: 'string' },
            action: { type: 'string', enum: ['show_menu'] },
            path: { type: 'array', items: { type: 'string' } },
        },
    ],
    [
        'computer_verify_state',
        'Verify a bounded expected state after an action. Derive predicates from the original user request, not merely your action arguments or observed output. Match the complete requested text including whitespace and non-ASCII characters. Satisfied predicates alone do not prove the whole task is complete.',
        'verify_state',
        {
            pid: { type: 'integer' },
            window_ref: { type: 'string' },
            expect: {
                type: 'array',
                minItems: 1,
                maxItems: 8,
                description: 'One to eight predicates combined with AND. Use one assertion per item: window.exists, window.bounds, or element.selector plus exactly one of exists/value_equals/enabled/selected. Put multiple assertions in separate items; never add unrelated placeholder conditions. Example: [{element:{selector:{role:"AXTextArea"},value_equals:"expected text"}}]. Use an observed role/label; multiple matching elements return unknown. selected is the control selection state, not a text selection range.',
                items: {
                    anyOf: [
                        {
                            type: 'object',
                            additionalProperties: false,
                            required: ['window'],
                            properties: {
                                window: {
                                    type: 'object',
                                    additionalProperties: false,
                                    required: ['exists'],
                                    properties: {
                                        exists: {
                                            type: 'boolean',
                                        },
                                    },
                                },
                            },
                        },
                        {
                            type: 'object',
                            additionalProperties: false,
                            required: ['window'],
                            properties: {
                                window: {
                                    type: 'object',
                                    additionalProperties: false,
                                    required: ['bounds'],
                                    properties: {
                                        bounds: {
                                            type: 'object',
                                            additionalProperties: false,
                                            required: ['x', 'y', 'width', 'height'],
                                            properties: {
                                                x: {
                                                    type: 'number',
                                                },
                                                y: {
                                                    type: 'number',
                                                },
                                                width: {
                                                    type: 'number',
                                                },
                                                height: {
                                                    type: 'number',
                                                },
                                                tolerance_px: {
                                                    type: 'number',
                                                    minimum: 0,
                                                    maximum: 100,
                                                },
                                            },
                                        },
                                    },
                                },
                            },
                        },
                        {
                            type: 'object',
                            additionalProperties: false,
                            required: ['element'],
                            properties: {
                                element: {
                                    type: 'object',
                                    additionalProperties: false,
                                    required: ['selector', 'exists'],
                                    properties: {
                                        selector: {
                                            type: 'object',
                                            additionalProperties: false,
                                            properties: {
                                                role: {
                                                    type: 'string',
                                                    minLength: 1,
                                                },
                                                label_contains: {
                                                    type: 'string',
                                                    minLength: 1,
                                                },
                                            },
                                        },
                                        exists: {
                                            type: 'boolean',
                                            enum: [true],
                                        },
                                    },
                                },
                            },
                        },
                        {
                            type: 'object',
                            additionalProperties: false,
                            required: ['element'],
                            properties: {
                                element: {
                                    type: 'object',
                                    additionalProperties: false,
                                    required: ['selector', 'value_equals'],
                                    properties: {
                                        selector: {
                                            type: 'object',
                                            additionalProperties: false,
                                            properties: {
                                                role: {
                                                    type: 'string',
                                                    minLength: 1,
                                                },
                                                label_contains: {
                                                    type: 'string',
                                                    minLength: 1,
                                                },
                                            },
                                        },
                                        value_equals: {
                                            type: 'string',
                                        },
                                    },
                                },
                            },
                        },
                        {
                            type: 'object',
                            additionalProperties: false,
                            required: ['element'],
                            properties: {
                                element: {
                                    type: 'object',
                                    additionalProperties: false,
                                    required: ['selector', 'enabled'],
                                    properties: {
                                        selector: {
                                            type: 'object',
                                            additionalProperties: false,
                                            properties: {
                                                role: {
                                                    type: 'string',
                                                    minLength: 1,
                                                },
                                                label_contains: {
                                                    type: 'string',
                                                    minLength: 1,
                                                },
                                            },
                                        },
                                        enabled: {
                                            type: 'boolean',
                                        },
                                    },
                                },
                            },
                        },
                        {
                            type: 'object',
                            additionalProperties: false,
                            required: ['element'],
                            properties: {
                                element: {
                                    type: 'object',
                                    additionalProperties: false,
                                    required: ['selector', 'selected'],
                                    properties: {
                                        selector: {
                                            type: 'object',
                                            additionalProperties: false,
                                            properties: {
                                                role: {
                                                    type: 'string',
                                                    minLength: 1,
                                                },
                                                label_contains: {
                                                    type: 'string',
                                                    minLength: 1,
                                                },
                                            },
                                        },
                                        selected: {
                                            type: 'boolean',
                                        },
                                    },
                                },
                            },
                        },
                    ],
                },
            },
            timeout_ms: { type: 'integer', minimum: 0, maximum: 10000 },
            stable_samples: { type: 'integer', minimum: 1, maximum: 5 },
            include_screenshot: { type: 'boolean' },
        },
    ],
];
/**
 * X11 has no focus-free input backend: the Linux driver refuses background delivery and
 * the client sends every input in the foreground. Offering the choice would only invite a
 * refused call, a re-observation and a retry per action.
 */
export const LINUX_FOREGROUND_INPUT = 'On Linux input goes to the target window, which is activated in the foreground before each action. Tell the user which app will take focus and why before acting, without asking for additional confirmation; if the user requires background-only, do not send input.';
const LINUX_DESCRIPTIONS = {
    app_launch: 'Launch a desktop application. Prefer bundle_id from computer_app_list. Interact through an exact window_ref from computer_window_list: on Linux each input activates that window in the foreground first, so tell the user which app will take focus before acting.',
    // The notes these three carry for macOS and Windows are not verified on Linux.
    app_activate: `Persistently activate a running app during window recovery after telling the user that foreground recovery is needed, unless the user requires background-only. This steals foreground and leaves it there. ${APP_ACTIVATE_TARGET}`,
    app_state: `${APP_STATE_INTRO} ${APP_STATE_NOTES}`,
    set_value: `${SET_VALUE_INTRO} ${SET_VALUE_NOTES}`,
    click: `${CLICK_TARGETS} Prefer a supported semantic action from the observed element; if the element_token route is verified ineffective, use x/y on the same exact window. ${LINUX_FOREGROUND_INPUT} Verify prior effects before retrying. Verify the resulting UI.`,
    drag: `Drag within an exact application window using coordinates from its fresh screenshot. ${LINUX_FOREGROUND_INPUT} Verify effects before retrying.`,
    type: `${TYPE_TEXT_NOTES} Target the field by its fresh element_token; if that is verified ineffective, use x/y on the same exact window. ${LINUX_FOREGROUND_INPUT} Verify prior effects before retrying.`,
    select_text: `Select all text in the observed editable field using its fresh element_token. ${LINUX_FOREGROUND_INPUT} If selection by element did not take, do not retry the same token: inspect the exact window with include_screenshot:true, then call this tool again without element_token, passing x/y inside that field in the original screenshot. ${SELECT_TEXT_COORDINATE_ROUTE}`,
    key: `Press a key or keyboard shortcut in an exact window, using a fresh element_token or a window-level key. ${LINUX_FOREGROUND_INPUT} Verify prior effects before retrying.`,
    scroll: `Scroll an exact application window or element through its fresh element_token; if that is verified ineffective, use x/y inside the visible scroll region of the same exact window. ${LINUX_FOREGROUND_INPUT} Verify prior effects before retrying.`,
};
/** The driver maps win/cmd to Super on Linux, where Ctrl carries the common shortcuts. */
const LINUX_PROPERTY_DESCRIPTIONS = {
    key: {
        key: 'One base key only, for example f, Return, or Escape. Put modifiers in the separate modifiers array: Ctrl+F is key:"f", modifiers:["ctrl"]. Do not pass ctrl+f as the key name.',
        modifiers: 'Use canonical driver names: ctrl, shift, alt (option also means alt), and win or cmd for the Super key. On Linux ctrl is the primary shortcut modifier (Ctrl+C, Ctrl+L); win and cmd mean Super, not Ctrl.',
        x: FOCUS_COORDINATE_DESCRIPTION,
    },
    select_text: { x: FOCUS_COORDINATE_DESCRIPTION },
    scroll: { x: `${SCROLL_REGION_POINT}.` },
};
export function computerUseDescription(kind, description) {
    return (process.platform === 'linux' ? LINUX_DESCRIPTIONS[kind] : undefined) ?? description;
}
/** computer_batch items are the input tools above, so the batch carries their foreground notice. */
export const BATCH_FOREGROUND_INPUT = `Each item follows the delivery rules of its computer_* tool. Before a batch with foreground input, meaning any item with delivery_mode:"foreground" or scope:"desktop", or a top-level scope:"desktop", tell the user which app will take focus and why, without asking for additional confirmation. Respect an explicit background-only constraint. ${MACOS_FOREGROUND_GATE}`;
export function computerUseProperties(kind, properties) {
    const linuxDescriptions = process.platform === 'linux' ? LINUX_PROPERTY_DESCRIPTIONS[kind] : undefined;
    return Object.fromEntries(Object.entries(properties)
        .filter(([key]) => !(kind === 'app_launch' && process.platform !== 'win32' && key === 'launch_path') &&
        !(process.platform === 'linux' && key === 'delivery_mode'))
        .map(([key, schema]) => {
        const description = linuxDescriptions?.[key];
        return [
            key,
            description ? { ...schema, description } : schema,
        ];
    })
        .map(([key, schema]) => {
        if (['key', 'type'].includes(kind) && key === 'scope') {
            return [
                key,
                {
                    ...schema,
                    description: `${schema.description} Desktop key/type use the current focus: omit x/y or set both to null. Coordinates do not focus a desktop control. Click separately when needed and verify focus/selection before typing.`,
                },
            ];
        }
        if (kind === 'app_state' && ['max_depth', 'max_elements'].includes(key)) {
            return [
                key,
                {
                    anyOf: [schema, { type: 'null' }],
                    description: 'Normally use null or omit this field to keep the native observation default. Set a number only to recover a demonstrably truncated observation; do not invent a small bound, including with query.',
                },
            ];
        }
        if (['click', 'type', 'key', 'select_text', 'scroll'].includes(kind) &&
            ['pid', 'window_ref', 'element_token', 'x', 'y'].includes(key)) {
            const description = schema.description;
            return [
                key,
                {
                    anyOf: [
                        key === 'element_token'
                            ? { ...schema, minLength: 1 }
                            : schema,
                        { type: 'null' },
                    ],
                    description: `${typeof description === 'string' ? description : ''} Optional target field: null means omitted. Coordinate input uses element_token:null; element input uses x:null and y:null. Never invent a target.`,
                },
            ];
        }
        return [key, schema];
    }));
}
//# sourceMappingURL=actions.js.map