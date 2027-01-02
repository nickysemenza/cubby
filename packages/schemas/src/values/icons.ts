/**
 * Cubby's icon vocabulary: every icon the web app and the Apple app draw, named
 * for what it means in Cubby rather than for its glyph. `pnpm generate` turns this
 * table into one standalone JSX module per icon
 * (`apps/web/src/ui/icons/<name>.gen.tsx`, compiled from Iconify JSON sets at
 * build time with zero runtime icon dependency) and the Swift `CubbyIcon` enum
 * (SF Symbols). Call sites, entity declarations and enum option glyphs name icons
 * only by these keys, so swapping a glyph, or a whole library, is an edit here.
 *
 * Rules the generator enforces:
 * - Name the meaning (`edit`, `ingredient`), never the glyph (`pencilSimple`).
 *   Names with glyph-variant words (Simple, Blank, Fill, Bold, Circle, Square) fail.
 * - One glyph per meaning. Two names may share a glyph pair only when one says
 *   `sameGlyphAs`, so a collision is a decision rather than an accident.
 * - Store the base glyph. Selected or emphasised state is a rendering trait:
 *   `weight="fill"` on web, `.symbolVariant(.fill)` in SwiftUI.
 * - Every entity key has an entry here under its camelCase key: the entity's icon,
 *   with its `emoji` text fallback.
 *
 * A name with only `iconify` exists on web only; with only `sfSymbol`, on Apple
 * only. Entity and enum option glyphs must have both.
 */

type GlyphPair =
  | { readonly iconify: string; readonly sfSymbol: string }
  | { readonly iconify: string; readonly sfSymbol?: never }
  | { readonly iconify?: never; readonly sfSymbol: string };

export type IconSpec = GlyphPair & {
  /**
   * Other names that deliberately draw the same glyph: one per platform group
   * this entry joins after an earlier name.
   */
  readonly sameGlyphAs?: string | readonly string[];
  /**
   * An entity's text fallback where an icon can't render (CLI output,
   * notifications, share text): one emoji, required on every entity entry.
   */
  readonly emoji?: string;
  /**
   * Omit the web `.gen.tsx` module for icons that only Apple draws today.
   */
  readonly web?: false;
};

export const ICONS = {
  // ── Entities (key = entity key in camelCase) ───────────────────────────
  cookbook: { iconify: "ph:book-open", sfSymbol: "book.closed", emoji: "📖" },
  wishlistItem: { iconify: "ph:heart", sfSymbol: "heart", emoji: "❤️" },
  price: { iconify: "ph:seal-percent", sfSymbol: "tag.circle", emoji: "💲" },
  artist: {
    iconify: "ph:microphone-stage",
    sfSymbol: "music.mic",
    emoji: "🎤",
  },
  place: { iconify: "ph:map-pin-area", sfSymbol: "mappin.circle", emoji: "🏟️" },
  outing: { iconify: "ph:ticket", sfSymbol: "ticket", emoji: "🎟️" },
  inventorySet: { iconify: "ph:coat-hanger", sfSymbol: "hanger", emoji: "👚" },
  device: { iconify: "ph:device-mobile", sfSymbol: "iphone", emoji: "📱" },
  deviceInstall: {
    iconify: "ph:app-window",
    sfSymbol: "app.badge",
    emoji: "📲",
  },
  email: { iconify: "ph:envelope", sfSymbol: "envelope", emoji: "✉️" },
  expense: {
    iconify: "ph:receipt",
    sfSymbol: "dollarsign.circle",
    emoji: "💸",
  },
  financialAccount: {
    iconify: "ph:bank",
    sfSymbol: "building.columns",
    emoji: "🏦",
  },
  financialTransaction: {
    iconify: "ph:credit-card",
    sfSymbol: "arrow.left.arrow.right",
    emoji: "💳",
  },
  gardenEntry: {
    iconify: "ph:note-pencil",
    sfSymbol: "text.badge.plus",
    emoji: "📓",
  },
  image: { iconify: "ph:image", sfSymbol: "photo", emoji: "🖼️" },
  imageJob: {
    iconify: "ph:image-square",
    sfSymbol: "photo.badge.checkmark",
    emoji: "🖼️",
  },
  ingredient: { iconify: "ph:carrot", sfSymbol: "carrot", emoji: "🥕" },
  inventory: { iconify: "ph:package", sfSymbol: "cube.box", emoji: "🗃️" },
  ledgerParty: { iconify: "ph:users", sfSymbol: "person.2", emoji: "👤" },
  ledgerTransfer: {
    iconify: "ph:arrows-left-right",
    sfSymbol: "arrow.left.arrow.right.circle",
    emoji: "🔁",
  },
  location: {
    iconify: "ph:map-pin",
    sfSymbol: "mappin.and.ellipse",
    emoji: "📍",
  },
  meal: {
    iconify: "ph:cooking-pot",
    sfSymbol: "fork.knife.circle",
    emoji: "🍽️",
  },
  plant: { iconify: "ph:leaf", sfSymbol: "leaf.circle", emoji: "🌿" },
  planting: { iconify: "ph:plant", sfSymbol: "leaf", emoji: "🌱" },
  product: { iconify: "ph:barcode", sfSymbol: "barcode", emoji: "📦" },
  productCategory: { iconify: "ph:tag", sfSymbol: "tag", emoji: "🏷️" },
  project: { iconify: "ph:hammer", sfSymbol: "hammer", emoji: "🛠️" },
  purchase: { iconify: "ph:shopping-cart", sfSymbol: "cart", emoji: "🧾" },
  recipe: { iconify: "ph:chef-hat", sfSymbol: "frying.pan", emoji: "🍳" },
  run: { iconify: "ph:robot", sfSymbol: "gearshape.2", emoji: "🤖" },
  shipment: { iconify: "ph:truck", sfSymbol: "shippingbox", emoji: "📦" },
  shopOrder: {
    iconify: "ph:receipt",
    sfSymbol: "receipt",
    sameGlyphAs: "expense",
    emoji: "🧾",
  },
  sourceTransactionRecord: {
    iconify: "ph:file-text",
    sfSymbol: "doc.text",
    emoji: "🧾",
  },
  spendingCategory: {
    iconify: "ph:chart-pie-slice",
    sfSymbol: "chart.pie",
    emoji: "🏷️",
  },
  task: { iconify: "ph:list-checks", sfSymbol: "checklist", emoji: "✅" },
  transactionImport: {
    iconify: "ph:files",
    sfSymbol: "tray.full",
    emoji: "📥",
  },
  usdaFood: { iconify: "ph:bowl-food", sfSymbol: "leaf.fill", emoji: "🍎" },
  vendor: { iconify: "ph:storefront", sfSymbol: "storefront", emoji: "🏪" },
  vendorAccount: {
    iconify: "ph:key",
    sfSymbol: "person.badge.key",
    emoji: "🔑",
  },

  // ── Wayfinding domains and app sections ────────────────────────────────
  today: { iconify: "ph:sun-horizon", sfSymbol: "sun.horizon" },
  work: { iconify: "ph:pulse", sfSymbol: "waveform.path.ecg" },
  calendar: { iconify: "ph:calendar-blank", sfSymbol: "calendar" },
  rankings: { iconify: "ph:trophy", sfSymbol: "trophy" },
  cook: {
    iconify: "ph:cooking-pot",
    sfSymbol: "frying.pan",
    sameGlyphAs: ["meal", "recipe"],
  },
  pantry: {
    iconify: "ph:warehouse",
    sfSymbol: "shippingbox",
    sameGlyphAs: "shipment",
    web: false,
  },
  plan: { iconify: "ph:kanban", sfSymbol: "hammer", sameGlyphAs: "project" },
  garden: { iconify: "ph:plant", sfSymbol: "leaf", sameGlyphAs: "planting" },
  house: { iconify: "ph:house", sfSymbol: "house" },
  purchases: { iconify: "ph:shopping-bag", sfSymbol: "bag" },
  finance: {
    iconify: "ph:credit-card",
    sfSymbol: "creditcard",
    sameGlyphAs: "financialTransaction",
  },
  records: { iconify: "ph:database", sfSymbol: "cylinder.split.1x2" },
  system: { iconify: "ph:gauge", sfSymbol: "gauge.with.dots.needle.33percent" },
  graph: {
    iconify: "ph:graph",
    sfSymbol: "point.3.connected.trianglepath.dotted",
  },
  labels: { iconify: "ph:qr-code", sfSymbol: "qrcode" },
  docs: { iconify: "ph:book-open-text", sfSymbol: "book.pages" },
  insights: { iconify: "ph:lightbulb", sfSymbol: "lightbulb" },
  cashFlow: { iconify: "ph:chart-line", sfSymbol: "chart.xyaxis.line" },
  contributions: { iconify: "ph:hand-coins", sfSymbol: "person.2.circle" },
  points: { iconify: "ph:medal", sfSymbol: "medal" },
  rules: { iconify: "ph:scales", sfSymbol: "scalemass" },
  pipelines: { iconify: "ph:flow-arrow", sfSymbol: "arrow.triangle.branch" },
  infrastructure: { iconify: "ph:cpu", sfSymbol: "server.rack" },
  schema: { iconify: "ph:tree-structure", sfSymbol: "list.bullet.indent" },
  shoppingList: { iconify: "ph:basket", sfSymbol: "basket" },
  whatCanIMake: { iconify: "ph:sparkle", sfSymbol: "sparkles" },
  sources: { iconify: "ph:tray-arrow-down", sfSymbol: "tray.and.arrow.down" },
  quality: { iconify: "ph:seal-check", sfSymbol: "checkmark.seal" },
  designSystem: { iconify: "ph:swatches", sfSymbol: "swatchpalette" },
  handled: { iconify: "ph:archive", sfSymbol: "archivebox" },

  // ── Actions ────────────────────────────────────────────────────────────
  add: { iconify: "ph:plus", sfSymbol: "plus" },
  decrement: { iconify: "ph:minus", sfSymbol: "minus" },
  close: { iconify: "ph:x", sfSymbol: "xmark" },
  clear: { iconify: "ph:x-circle", sfSymbol: "xmark.circle.fill" },
  check: { iconify: "ph:check", sfSymbol: "checkmark" },
  approve: { iconify: "ph:check-circle", sfSymbol: "checkmark.circle" },
  delete: { iconify: "ph:trash", sfSymbol: "trash" },
  remove: { iconify: "ph:minus-circle", sfSymbol: "minus.circle.fill" },
  edit: { iconify: "ph:pencil-simple", sfSymbol: "pencil" },
  note: {
    iconify: "ph:note-pencil",
    sfSymbol: "square.and.pencil",
    sameGlyphAs: "gardenEntry",
  },
  copy: { iconify: "ph:copy", sfSymbol: "doc.on.doc" },
  paste: { iconify: "ph:clipboard-text", sfSymbol: "doc.on.clipboard" },
  search: { iconify: "ph:magnifying-glass", sfSymbol: "magnifyingglass" },
  zoomIn: {
    iconify: "ph:magnifying-glass-plus",
    sfSymbol: "plus.magnifyingglass",
  },
  zoomOut: {
    iconify: "ph:magnifying-glass-minus",
    sfSymbol: "minus.magnifyingglass",
  },
  filter: {
    iconify: "ph:funnel",
    sfSymbol: "line.3.horizontal.decrease.circle",
  },
  sort: { iconify: "ph:arrows-down-up", sfSymbol: "arrow.up.arrow.down" },
  sortAscending: { iconify: "ph:sort-ascending" },
  sortDescending: { iconify: "ph:sort-descending" },
  moveUp: { iconify: "ph:arrow-up", sfSymbol: "arrow.up" },
  moveDown: { iconify: "ph:arrow-down", sfSymbol: "arrow.down" },
  back: { iconify: "ph:arrow-left", sfSymbol: "arrow.left" },
  forward: { iconify: "ph:arrow-right", sfSymbol: "arrow.right" },
  open: { iconify: "ph:arrow-up-right", sfSymbol: "arrow.up.right" },
  externalLink: {
    iconify: "ph:arrow-square-out",
    sfSymbol: "arrow.up.right.square",
  },
  openInBrowser: { sfSymbol: "safari" },
  newWindow: {
    iconify: "ph:app-window",
    sfSymbol: "macwindow.badge.plus",
    sameGlyphAs: "deviceInstall",
    web: false,
  },
  share: {
    iconify: "ph:export",
    sfSymbol: "square.and.arrow.up",
    web: false,
  },
  download: {
    iconify: "ph:download-simple",
    sfSymbol: "square.and.arrow.down",
  },
  upload: { iconify: "ph:upload-simple", sfSymbol: "icloud.and.arrow.up" },
  fileImport: { iconify: "ph:file-arrow-up", sfSymbol: "doc.badge.arrow.up" },
  print: { iconify: "ph:printer", sfSymbol: "printer" },
  refresh: { iconify: "ph:arrow-clockwise", sfSymbol: "arrow.clockwise" },
  sync: {
    iconify: "ph:arrows-clockwise",
    sfSymbol: "arrow.triangle.2.circlepath",
  },
  reset: {
    iconify: "ph:arrow-counter-clockwise",
    sfSymbol: "arrow.counterclockwise",
  },
  undo: { iconify: "ph:arrow-u-up-left", sfSymbol: "arrow.uturn.backward" },
  redo: { iconify: "ph:arrow-u-up-right", sfSymbol: "arrow.uturn.forward" },
  merge: { iconify: "ph:arrows-merge", sfSymbol: "arrow.triangle.merge" },
  split: {
    iconify: "ph:arrows-split",
    sfSymbol: "arrow.triangle.branch",
    sameGlyphAs: "pipelines",
  },
  transfer: {
    iconify: "ph:arrows-left-right",
    sfSymbol: "arrow.left.arrow.right",
    sameGlyphAs: ["ledgerTransfer", "financialTransaction"],
  },
  link: { iconify: "ph:link", sfSymbol: "link" },
  unlink: { iconify: "ph:link-break" },
  pin: { iconify: "ph:push-pin", sfSymbol: "pin" },
  unpin: { iconify: "ph:push-pin-slash", sfSymbol: "pin.slash" },
  lock: { iconify: "ph:lock", sfSymbol: "lock" },
  unlock: { iconify: "ph:lock-open", sfSymbol: "lock.open" },
  show: { iconify: "ph:eye", sfSymbol: "eye" },
  hide: { iconify: "ph:eye-slash", sfSymbol: "eye.slash" },
  maximize: {
    iconify: "ph:arrows-out-simple",
    sfSymbol: "arrow.up.left.and.arrow.down.right",
  },
  expandAll: { iconify: "ph:corners-out" },
  collapseAll: { iconify: "ph:corners-in" },
  collapse: { iconify: "ph:arrows-in-line-vertical" },
  play: { iconify: "ph:play", sfSymbol: "play" },
  pause: { iconify: "ph:pause", sfSymbol: "pause" },
  stop: { iconify: "ph:stop-circle", sfSymbol: "stop.circle", web: false },
  send: { iconify: "ph:paper-plane-tilt", sfSymbol: "paperplane" },
  signIn: { iconify: "ph:sign-in" },
  signOut: { iconify: "ph:sign-out" },
  scan: { iconify: "ph:scan", sfSymbol: "viewfinder" },
  scanBarcode: {
    iconify: "ph:barcode",
    sfSymbol: "barcode.viewfinder",
    sameGlyphAs: "product",
  },
  recognizeText: { sfSymbol: "text.viewfinder" },
  camera: { iconify: "ph:camera", sfSymbol: "camera" },
  textMessage: { iconify: "ph:chat-text", sfSymbol: "message" },
  addPhoto: { iconify: "ph:camera-plus", sfSymbol: "photo.badge.plus" },
  importPhotos: { sfSymbol: "photo.badge.arrow.down" },
  addToCalendar: {
    iconify: "ph:calendar-plus",
    sfSymbol: "calendar.badge.plus",
  },
  addToStack: { iconify: "ph:stack-plus" },
  removeFromStack: { iconify: "ph:stack-minus" },
  addFolder: { iconify: "ph:folder-simple-plus" },
  cutOut: { iconify: "ph:scissors", sfSymbol: "scissors" },
  describeImage: { iconify: "ph:text-aa", sfSymbol: "text.below.photo" },
  convert: { iconify: "ph:calculator", sfSymbol: "function" },
  dragHandle: {
    iconify: "ph:dots-six-vertical",
    sfSymbol: "line.3.horizontal",
  },
  more: { iconify: "ph:dots-three", sfSymbol: "ellipsis" },
  options: {
    iconify: "ph:sliders-horizontal",
    sfSymbol: "slider.horizontal.3",
  },
  settings: { iconify: "ph:gear", sfSymbol: "gearshape" },
  sidebar: { iconify: "ph:sidebar-simple", sfSymbol: "sidebar.left" },
  inspector: {
    iconify: "ph:sidebar",
    sfSymbol: "sidebar.trailing",
    web: false,
  },
  focus: { iconify: "ph:crosshair", sfSymbol: "scope" },
  selectTool: { iconify: "ph:cursor" },
  panTool: { iconify: "ph:hand" },
  explore: {
    iconify: "ph:compass",
    sfSymbol: "safari",
    sameGlyphAs: "openInBrowser",
  },
  minimap: { iconify: "ph:map-trifold", sfSymbol: "map" },
  cluster: { iconify: "ph:circles-three" },
  path: { iconify: "ph:path" },
  appearance: { iconify: "ph:palette", sfSymbol: "paintpalette" },

  // ── Direction and disclosure ───────────────────────────────────────────
  chevronDown: { iconify: "ph:caret-down", sfSymbol: "chevron.down" },
  chevronUp: { iconify: "ph:caret-up", sfSymbol: "chevron.up" },
  chevronLeft: { iconify: "ph:caret-left", sfSymbol: "chevron.backward" },
  chevronRight: { iconify: "ph:caret-right", sfSymbol: "chevron.forward" },
  savedView: { iconify: "ph:bookmark", sfSymbol: "bookmark" },
  adjust: { iconify: "ph:plus-minus", sfSymbol: "plus.forwardslash.minus" },
  primary: { iconify: "ph:star", sfSymbol: "star" },

  // ── Status ─────────────────────────────────────────────────────────────
  success: {
    iconify: "ph:check-circle",
    sfSymbol: "checkmark.circle.fill",
    sameGlyphAs: "approve",
  },
  failure: {
    iconify: "ph:x-circle",
    sfSymbol: "xmark.octagon",
    sameGlyphAs: "clear",
  },
  warning: { iconify: "ph:warning", sfSymbol: "exclamationmark.triangle" },
  error: { iconify: "ph:warning-circle", sfSymbol: "exclamationmark.circle" },
  info: { iconify: "ph:info", sfSymbol: "info.circle" },
  unknown: { iconify: "ph:question", sfSymbol: "questionmark.circle" },
  unfiled: {
    iconify: "ph:folder-simple-dashed",
    sfSymbol: "questionmark.folder",
    web: false,
  },
  pending: { iconify: "ph:clock", sfSymbol: "clock" },
  time: { iconify: "ph:timer", sfSymbol: "timer" },
  overdue: {
    iconify: "ph:calendar-x",
    sfSymbol: "clock.badge.exclamationmark",
  },
  history: {
    iconify: "ph:clock-counter-clockwise",
    sfSymbol: "clock.arrow.circlepath",
  },
  waiting: { iconify: "ph:hourglass", sfSymbol: "hourglass" },
  notStarted: { iconify: "ph:circle-dashed", sfSymbol: "circle.dashed" },
  inProgress: { iconify: "ph:circle-half", sfSymbol: "circle.lefthalf.filled" },
  incomplete: { iconify: "ph:circle", sfSymbol: "circle" },
  checkbox: { iconify: "ph:square", sfSymbol: "square", web: false },
  checkboxChecked: {
    iconify: "ph:check-square",
    sfSymbol: "checkmark.square",
    web: false,
  },
  paused: { iconify: "ph:pause-circle", sfSymbol: "pause.circle" },
  blocked: { iconify: "ph:prohibit", sfSymbol: "nosign" },
  excluded: {
    iconify: "ph:minus-circle",
    sfSymbol: "minus.circle",
    sameGlyphAs: "remove",
  },
  verified: {
    iconify: "ph:seal-check",
    sfSymbol: "checkmark.seal",
    sameGlyphAs: "quality",
  },
  security: { iconify: "ph:shield-check", sfSymbol: "checkmark.shield" },
  risk: { iconify: "ph:shield-warning", sfSymbol: "exclamationmark.shield" },
  offline: { iconify: "ph:wifi-slash", sfSymbol: "wifi.slash" },
  loading: { iconify: "ph:circle-notch" },
  inherited: {
    iconify: "ph:arrow-bend-down-right",
    sfSymbol: "arrow.turn.down.right",
  },
  update: { iconify: "ph:arrow-circle-down", sfSymbol: "arrow.down.app" },
  noMatch: { iconify: "ph:question-mark", sfSymbol: "camera.metering.unknown" },
  noLocation: {
    iconify: "ph:map-pin-line",
    sfSymbol: "mappin.slash",
    web: false,
  },
  brokenImage: {
    iconify: "ph:image-broken",
    sfSymbol: "photo.badge.exclamationmark",
  },
  calendarProblem: {
    iconify: "ph:calendar-x",
    sfSymbol: "calendar.badge.exclamationmark",
    sameGlyphAs: "overdue",
    web: false,
  },
  emptySlot: {
    iconify: "ph:selection-slash",
    sfSymbol: "square.dashed",
    web: false,
  },
  valuePresent: {
    iconify: "ph:circle",
    sfSymbol: "circle.fill",
    sameGlyphAs: "incomplete",
  },

  // ── Concepts ───────────────────────────────────────────────────────────
  ai: {
    iconify: "ph:sparkle",
    sfSymbol: "sparkles",
    sameGlyphAs: "whatCanIMake",
  },
  agent: {
    iconify: "ph:robot",
    sfSymbol: "sparkles",
    sameGlyphAs: ["run", "ai"],
  },
  thinking: { iconify: "ph:brain", sfSymbol: "brain" },
  notification: { iconify: "ph:bell", sfSymbol: "bell" },
  flagged: { iconify: "ph:flag", sfSymbol: "flag" },
  attachment: { iconify: "ph:paperclip", sfSymbol: "paperclip" },
  debug: { iconify: "ph:bug", sfSymbol: "ladybug" },
  code: {
    iconify: "ph:code",
    sfSymbol: "chevron.left.forwardslash.chevron.right",
  },
  terminal: { iconify: "ph:terminal", sfSymbol: "terminal" },
  experiment: { iconify: "ph:flask", sfSymbol: "testtube.2" },
  maintenance: { iconify: "ph:wrench", sfSymbol: "wrench.and.screwdriver" },
  repair: { iconify: "ph:bandaids", sfSymbol: "bandage" },
  emailImport: { iconify: "ph:envelope-open", sfSymbol: "envelope.open" },
  automation: { iconify: "ph:lightning", sfSymbol: "bolt" },
  health: {
    iconify: "ph:heartbeat",
    sfSymbol: "waveform.path.ecg",
    sameGlyphAs: "work",
  },
  activity: {
    iconify: "ph:pulse",
    sfSymbol: "waveform.path",
    sameGlyphAs: "work",
  },
  breakdown: { iconify: "ph:chart-bar", sfSymbol: "chart.bar" },
  trend: { iconify: "ph:trend-up", sfSymbol: "chart.line.uptrend.xyaxis" },
  hierarchy: {
    iconify: "ph:tree-structure",
    sfSymbol: "list.bullet.indent",
    sameGlyphAs: "schema",
  },
  flow: {
    iconify: "ph:flow-arrow",
    sfSymbol: "arrow.triangle.branch",
    sameGlyphAs: "pipelines",
  },
  branch: {
    iconify: "ph:git-branch",
    sfSymbol: "arrow.triangle.branch",
    sameGlyphAs: "split",
  },
  variant: {
    iconify: "ph:git-fork",
    sfSymbol: "arrow.triangle.branch",
    sameGlyphAs: "split",
    web: false,
  },
  computed: {
    iconify: "ph:function",
    sfSymbol: "function",
    sameGlyphAs: "convert",
  },
  equals: { iconify: "ph:equals", sfSymbol: "equal.circle" },
  person: { iconify: "ph:user", sfSymbol: "person" },
  people: {
    iconify: "ph:users",
    sfSymbol: "person.2",
    sameGlyphAs: "ledgerParty",
  },
  account: { iconify: "ph:user-circle", sfSymbol: "person.crop.circle" },
  household: { iconify: "ph:couch", sfSymbol: "sofa" },
  web: { iconify: "ph:globe", sfSymbol: "globe" },
  mobile: {
    iconify: "ph:device-mobile",
    sfSymbol: "iphone",
    sameGlyphAs: "device",
  },
  laptop: { iconify: "ph:laptop", sfSymbol: "laptopcomputer" },
  desktop: { iconify: "ph:desktop", sfSymbol: "desktopcomputer" },
  app: {
    iconify: "ph:app-window",
    sfSymbol: "app",
    sameGlyphAs: "deviceInstall",
  },
  window: {
    iconify: "ph:app-window",
    sfSymbol: "macwindow",
    sameGlyphAs: "app",
    web: false,
  },
  server: {
    iconify: "ph:hard-drives",
    sfSymbol: "server.rack",
    sameGlyphAs: "infrastructure",
  },
  integration: { iconify: "ph:plug", sfSymbol: "powerplug" },
  key: { iconify: "ph:key", sfSymbol: "key", sameGlyphAs: "vendorAccount" },
  systemTheme: {
    iconify: "ph:monitor",
    sfSymbol: "circle.lefthalf.filled",
    sameGlyphAs: "inProgress",
  },
  lightTheme: { iconify: "ph:sun", sfSymbol: "sun.max" },
  darkTheme: { iconify: "ph:moon", sfSymbol: "moon" },
  nightMode: { iconify: "ph:moon-stars", sfSymbol: "moon.stars" },
  emoji: { iconify: "ph:smiley", sfSymbol: "face.smiling" },
  text: { iconify: "ph:text-t", sfSymbol: "textformat" },
  number: { iconify: "ph:hash", sfSymbol: "number" },
  boolean: { iconify: "ph:toggle-left", sfSymbol: "switch.2" },
  choice: { iconify: "ph:list-bullets", sfSymbol: "list.bullet.circle" },
  structured: { iconify: "ph:brackets-curly", sfSymbol: "curlybraces" },
  tags: { iconify: "ph:tag-chevron", sfSymbol: "tag.square" },
  identifier: { iconify: "ph:fingerprint", sfSymbol: "number.square" },
  alias: { iconify: "ph:quotes", sfSymbol: "quote.opening" },
  brand: { iconify: "ph:seal", sfSymbol: "seal" },
  created: {
    iconify: "ph:calendar-plus",
    sfSymbol: "calendar.badge.plus",
    sameGlyphAs: "addToCalendar",
  },
  acquisitionOrigin: { iconify: "ph:gift", sfSymbol: "gift" },
  packageForm: { iconify: "ph:cube-focus", sfSymbol: "shippingbox.circle" },
  date: {
    iconify: "ph:calendar-blank",
    sfSymbol: "calendar",
    sameGlyphAs: "calendar",
  },
  scheduled: {
    iconify: "ph:calendar-check",
    sfSymbol: "calendar.badge.checkmark",
  },
  photos: { iconify: "ph:images", sfSymbol: "photo.on.rectangle.angled" },
  pdf: { iconify: "ph:file-pdf", sfSymbol: "doc.richtext" },
  document: {
    iconify: "ph:file-text",
    sfSymbol: "doc.text",
    sameGlyphAs: "sourceTransactionRecord",
  },
  evidence: {
    iconify: "ph:file-magnifying-glass",
    sfSymbol: "doc.text.magnifyingglass",
  },
  inbox: {
    iconify: "ph:tray-arrow-down",
    sfSymbol: "tray.and.arrow.down",
    sameGlyphAs: "sources",
  },
  outbox: { iconify: "ph:tray-arrow-up", sfSymbol: "tray.and.arrow.up" },
  unsorted: { iconify: "ph:tray", sfSymbol: "tray" },
  stack: { iconify: "ph:stack", sfSymbol: "square.stack.3d.up" },
  item: {
    iconify: "ph:package",
    sfSymbol: "shippingbox",
    sameGlyphAs: ["inventory", "shipment"],
  },
  receipt: {
    iconify: "ph:receipt",
    sfSymbol: "receipt",
    sameGlyphAs: "shopOrder",
  },
  money: { iconify: "ph:currency-dollar", sfSymbol: "dollarsign" },
  income: { iconify: "ph:money", sfSymbol: "banknote" },
  fee: {
    iconify: "ph:coins",
    sfSymbol: "dollarsign.circle",
    sameGlyphAs: "expense",
  },
  interest: { iconify: "ph:percent", sfSymbol: "percent" },
  tax: {
    iconify: "ph:percent",
    sfSymbol: "percent",
    sameGlyphAs: "interest",
  },
  discount: {
    iconify: "ph:tag",
    sfSymbol: "tag",
    sameGlyphAs: "productCategory",
  },
  tip: {
    iconify: "ph:heart",
    sfSymbol: "heart",
    sameGlyphAs: "wishlistItem",
  },
  refund: {
    iconify: "ph:arrow-u-up-left",
    sfSymbol: "arrow.uturn.left",
    sameGlyphAs: "undo",
  },
  cardPayment: {
    iconify: "ph:credit-card",
    sfSymbol: "creditcard",
    sameGlyphAs: "finance",
  },
  reimbursement: {
    iconify: "ph:hand-coins",
    sfSymbol: "dollarsign.arrow.circlepath",
    sameGlyphAs: "contributions",
  },
  wallet: { iconify: "ph:wallet", sfSymbol: "wallet.bifold" },
  building: { iconify: "ph:buildings", sfSymbol: "building.2" },
  other: { iconify: "ph:dots-three-circle", sfSymbol: "ellipsis.circle" },
  discovery: { iconify: "ph:binoculars", sfSymbol: "binoculars" },
  manual: { iconify: "ph:hand-pointing", sfSymbol: "hand.point.up.left" },
  sweep: { iconify: "ph:broom", sfSymbol: "wind" },
  harvest: {
    iconify: "ph:basket",
    sfSymbol: "basket",
    sameGlyphAs: "shoppingList",
  },
  target: { iconify: "ph:target", sfSymbol: "target" },
  table: { iconify: "ph:table", sfSymbol: "tablecells" },
  cards: { iconify: "ph:cards", sfSymbol: "rectangle.grid.1x2" },
  grid: { iconify: "ph:grid-four", sfSymbol: "square.grid.2x2" },
  contactSheet: { iconify: "ph:grid-nine", sfSymbol: "square.grid.3x3" },
  list: { iconify: "ph:list", sfSymbol: "list.bullet" },
  rows: { iconify: "ph:rows", sfSymbol: "rectangle.split.1x2" },
  overlap: {
    iconify: "ph:intersect-square",
    sfSymbol: "square.on.square.intersection.dashed",
  },
  partial: {
    iconify: "ph:intersect",
    sfSymbol: "circle.lefthalf.filled",
    sameGlyphAs: "inProgress",
  },
  layout: {
    iconify: "ph:layout",
    sfSymbol: "rectangle.3.group",
    web: false,
  },
  outline: {
    iconify: "ph:list-dashes",
    sfSymbol: "list.bullet.indent",
    sameGlyphAs: "schema",
  },

  // ── Household domains (product categories, location types, units, meals) ─
  food: { iconify: "ph:fork-knife", sfSymbol: "fork.knife" },
  books: { iconify: "ph:books", sfSymbol: "books.vertical" },
  music: { iconify: "ph:vinyl-record", sfSymbol: "music.note" },
  tools: {
    iconify: "ph:wrench",
    sfSymbol: "wrench",
    sameGlyphAs: "maintenance",
  },
  toolConsumables: { iconify: "ph:disc", sfSymbol: "opticaldisc" },
  toolAccessories: {
    iconify: "ph:gear",
    sfSymbol: "gearshape",
    sameGlyphAs: "settings",
  },
  storage: {
    iconify: "ph:archive",
    sfSymbol: "archivebox",
    sameGlyphAs: "handled",
  },
  hardware: { iconify: "ph:nut", sfSymbol: "bolt", sameGlyphAs: "automation" },
  electronics: {
    iconify: "ph:cpu",
    sfSymbol: "cpu",
    sameGlyphAs: "infrastructure",
  },
  software: { iconify: "ph:app-store-logo", sfSymbol: "app.badge.checkmark" },
  subscriptions: { iconify: "ph:repeat", sfSymbol: "repeat" },
  supplies: {
    iconify: "ph:toolbox",
    sfSymbol: "shippingbox.and.arrow.backward",
  },
  apparel: { iconify: "ph:t-shirt", sfSymbol: "tshirt" },
  services: { iconify: "ph:handshake", sfSymbol: "person.2.wave.2" },
  room: { iconify: "ph:house", sfSymbol: "house", sameGlyphAs: "house" },
  area: {
    iconify: "ph:squares-four",
    sfSymbol: "square.grid.2x2",
    sameGlyphAs: "grid",
  },
  bag: {
    iconify: "ph:shopping-bag",
    sfSymbol: "bag",
    sameGlyphAs: "purchases",
  },
  shelf: {
    iconify: "ph:stack",
    sfSymbol: "square.stack.3d.up",
    sameGlyphAs: "stack",
  },
  drawer: {
    iconify: "ph:file-archive",
    sfSymbol: "archivebox",
    sameGlyphAs: "handled",
  },
  cabinet: { iconify: "ph:cube", sfSymbol: "cube" },
  bed: { iconify: "ph:plant", sfSymbol: "leaf", sameGlyphAs: "planting" },
  planter: { iconify: "ph:flower", sfSymbol: "camera.macro" },
  furniture: { iconify: "ph:armchair", sfSymbol: "chair.lounge" },
  weight: { iconify: "ph:scales", sfSymbol: "scalemass", sameGlyphAs: "rules" },
  volume: { iconify: "ph:drop", sfSymbol: "drop" },
  calories: { iconify: "ph:flame", sfSymbol: "flame" },
  protein: { iconify: "ph:fish", sfSymbol: "fish" },
  carbs: { iconify: "ph:grains", sfSymbol: "fork.knife", sameGlyphAs: "food" },
  fat: { iconify: "ph:drop-half", sfSymbol: "drop.halffull" },
  fiber: {
    iconify: "ph:carrot",
    sfSymbol: "carrot",
    sameGlyphAs: "ingredient",
  },
  coaching: { iconify: "ph:target", sfSymbol: "target", sameGlyphAs: "target" },
  sleep: { iconify: "ph:bed", sfSymbol: "bed.double" },
  sleepStages: {
    iconify: "ph:moon-stars",
    sfSymbol: "moon.zzz",
    sameGlyphAs: "nightMode",
  },
  steps: { iconify: "ph:footprints", sfSymbol: "figure.walk" },
  activeEnergy: { iconify: "ph:person-simple-run", sfSymbol: "figure.run" },
  exercise: { iconify: "ph:barbell", sfSymbol: "dumbbell" },
  energyExpenditure: {
    iconify: "ph:speedometer",
    sfSymbol: "flame.gauge.open",
  },
  heartRate: {
    iconify: "ph:heart",
    sfSymbol: "heart",
    sameGlyphAs: "wishlistItem",
  },
  heartRateVariability: {
    iconify: "ph:wave-sine",
    sfSymbol: "waveform.path.ecg.rectangle",
  },
  bodyComposition: {
    iconify: "ph:person-arms-spread",
    sfSymbol: "figure.arms.open",
  },
  transitTime: {
    iconify: "ph:clock-countdown",
    sfSymbol: "truck.box.badge.clock",
  },
  temperature: { iconify: "ph:thermometer", sfSymbol: "thermometer.medium" },
  length: { iconify: "ph:ruler", sfSymbol: "ruler" },
  shapes: { iconify: "ph:shapes", sfSymbol: "square.on.circle" },
  breakfast: {
    iconify: "ph:sun-horizon",
    sfSymbol: "sun.horizon",
    sameGlyphAs: "today",
  },
  brunch: { iconify: "ph:bread", sfSymbol: "birthday.cake" },
  lunch: { iconify: "ph:sun", sfSymbol: "sun.max", sameGlyphAs: "lightTheme" },
  dinner: { iconify: "ph:moon", sfSymbol: "moon", sameGlyphAs: "darkTheme" },
  snack: { iconify: "ph:cookie", sfSymbol: "takeoutbag.and.cup.and.straw" },
  dessert: { iconify: "ph:ice-cream", sfSymbol: "birthday.cake.fill" },
  drink: { iconify: "ph:coffee", sfSymbol: "cup.and.saucer" },

  // ── Project trades ─────────────────────────────────────────────────────
  planning: {
    iconify: "ph:clipboard-text",
    sfSymbol: "list.clipboard",
    sameGlyphAs: "paste",
  },
  demolition: { iconify: "ph:trash", sfSymbol: "trash", sameGlyphAs: "delete" },
  construction: {
    iconify: "ph:hammer",
    sfSymbol: "hammer",
    sameGlyphAs: "project",
  },
  drywall: {
    iconify: "ph:square",
    sfSymbol: "square",
    sameGlyphAs: "checkbox",
  },
  electrical: {
    iconify: "ph:lightning",
    sfSymbol: "bolt",
    sameGlyphAs: "automation",
  },
  plumbing: { iconify: "ph:drop", sfSymbol: "drop", sameGlyphAs: "volume" },
  mechanical: { iconify: "ph:fan", sfSymbol: "fan" },
  cabinetry: {
    iconify: "ph:archive",
    sfSymbol: "archivebox",
    sameGlyphAs: "handled",
  },
  countertop: { iconify: "ph:rectangle", sfSymbol: "rectangle" },
  flooring: {
    iconify: "ph:grid-nine",
    sfSymbol: "square.grid.3x3",
    sameGlyphAs: "contactSheet",
  },
  millwork: { iconify: "ph:ruler", sfSymbol: "ruler", sameGlyphAs: "length" },
  finishes: { iconify: "ph:paint-roller", sfSymbol: "paintbrush.pointed" },
  appliances: { iconify: "ph:oven", sfSymbol: "oven" },
  landscaping: { iconify: "ph:tree", sfSymbol: "tree" },
  logistics: {
    iconify: "ph:truck",
    sfSymbol: "truck.box",
    sameGlyphAs: "shipment",
  },
  metalworking: {
    iconify: "ph:wrench",
    sfSymbol: "wrench.adjustable",
    sameGlyphAs: "maintenance",
  },
  crafts: {
    iconify: "ph:palette",
    sfSymbol: "paintpalette",
    sameGlyphAs: "appearance",
  },
  auto: { iconify: "ph:car", sfSymbol: "car" },
  travel: { iconify: "ph:airplane-tilt", sfSymbol: "airplane" },

  // ── Outing kinds ───────────────────────────────────────────────────────
  concert: { iconify: "ph:music-notes", sfSymbol: "music.note.list" },
  festival: { iconify: "ph:tent", sfSymbol: "tent" },
  comedy: {
    iconify: "ph:smiley",
    sfSymbol: "face.smiling",
    sameGlyphAs: "emoji",
  },
  theater: { iconify: "ph:mask-happy", sfSymbol: "theatermasks" },
  sports: { iconify: "ph:basketball", sfSymbol: "sportscourt" },

  // ── Shared attribute concepts (after entries they alias) ───────────────
  kind: {
    iconify: "ph:shapes",
    sfSymbol: "square.on.circle",
    sameGlyphAs: "shapes",
  },
  commodity: {
    iconify: "ph:grains",
    sfSymbol: "circle.grid.2x2",
    sameGlyphAs: "carbs",
  },

  // ── Brand marks (Iconify JSON sets compiled at build time) ─────────────
  providerOpenai: { iconify: "simple-icons:openai" },
  providerAnthropic: { iconify: "simple-icons:claude" },
  providerGoogle: { iconify: "simple-icons:googlegemini" },
  providerCloudflare: { iconify: "simple-icons:cloudflare" },
  providerTypesafe: { iconify: "logos:typesafe-ai" },
} as const satisfies Record<string, IconSpec>;

export type IconName = keyof typeof ICONS;

type HasBoth<K extends IconName> = (typeof ICONS)[K] extends {
  readonly iconify: string;
  readonly sfSymbol: string;
}
  ? K
  : never;

/** Names drawable on both platforms: what entity and enum option glyphs may use. */
export type CrossPlatformIconName = { [K in IconName]: HasBoth<K> }[IconName];

/** Names drawable on Apple: what native-only surfaces (native action plans) may use. */
export type AppleIconName = {
  [K in IconName]: (typeof ICONS)[K] extends { readonly sfSymbol: string }
    ? K
    : never;
}[IconName];
