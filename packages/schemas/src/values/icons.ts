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
 * A name with only `phosphor` exists on web only; with only `sfSymbol`, on Apple
 * only. Entity and enum option glyphs must have both.
 */

type GlyphPair =
  | {
      readonly phosphor: string;
      readonly iconify?: never;
      readonly sfSymbol: string;
    }
  | {
      readonly phosphor: string;
      readonly iconify?: never;
      readonly sfSymbol?: never;
    }
  | {
      readonly phosphor?: never;
      readonly iconify: string;
      readonly sfSymbol?: string;
    }
  | {
      readonly phosphor?: never;
      readonly iconify?: never;
      readonly sfSymbol: string;
    };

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
};

export const ICONS = {
  // ── Entities (key = entity key in camelCase) ───────────────────────────
  cookbook: { phosphor: "BookOpen", sfSymbol: "book.closed", emoji: "📖" },
  wishlistItem: { phosphor: "Heart", sfSymbol: "heart", emoji: "❤️" },
  artist: { phosphor: "MicrophoneStage", sfSymbol: "music.mic", emoji: "🎤" },
  place: { phosphor: "MapPinArea", sfSymbol: "mappin.circle", emoji: "🏟️" },
  outing: { phosphor: "Ticket", sfSymbol: "ticket", emoji: "🎟️" },
  device: { phosphor: "DeviceMobile", sfSymbol: "iphone", emoji: "📱" },
  deviceInstall: { phosphor: "AppWindow", sfSymbol: "app.badge", emoji: "📲" },
  email: { phosphor: "Envelope", sfSymbol: "envelope", emoji: "✉️" },
  expense: { phosphor: "Receipt", sfSymbol: "dollarsign.circle", emoji: "💸" },
  financialAccount: {
    phosphor: "Bank",
    sfSymbol: "building.columns",
    emoji: "🏦",
  },
  financialTransaction: {
    phosphor: "CreditCard",
    sfSymbol: "arrow.left.arrow.right",
    emoji: "💳",
  },
  gardenEntry: {
    phosphor: "NotePencil",
    sfSymbol: "text.badge.plus",
    emoji: "📓",
  },
  image: { phosphor: "Image", sfSymbol: "photo", emoji: "🖼️" },
  imageJob: {
    phosphor: "ImageSquare",
    sfSymbol: "photo.badge.checkmark",
    emoji: "🖼️",
  },
  ingredient: { phosphor: "Carrot", sfSymbol: "carrot", emoji: "🥕" },
  inventory: { phosphor: "Package", sfSymbol: "cube.box", emoji: "🗃️" },
  ledgerParty: { phosphor: "Users", sfSymbol: "person.2", emoji: "👤" },
  ledgerTransfer: {
    phosphor: "ArrowsLeftRight",
    sfSymbol: "arrow.left.arrow.right.circle",
    emoji: "🔁",
  },
  location: { phosphor: "MapPin", sfSymbol: "mappin.and.ellipse", emoji: "📍" },
  meal: { phosphor: "CookingPot", sfSymbol: "fork.knife.circle", emoji: "🍽️" },
  plant: { phosphor: "Leaf", sfSymbol: "leaf.circle", emoji: "🌿" },
  planting: { phosphor: "Plant", sfSymbol: "leaf", emoji: "🌱" },
  product: { phosphor: "Barcode", sfSymbol: "barcode", emoji: "📦" },
  productCategory: { phosphor: "Tag", sfSymbol: "tag", emoji: "🏷️" },
  project: { phosphor: "Hammer", sfSymbol: "hammer", emoji: "🛠️" },
  purchase: { phosphor: "ShoppingCart", sfSymbol: "cart", emoji: "🧾" },
  recipe: { phosphor: "ChefHat", sfSymbol: "frying.pan", emoji: "🍳" },
  run: { phosphor: "Robot", sfSymbol: "gearshape.2", emoji: "🤖" },
  shipment: { phosphor: "Truck", sfSymbol: "shippingbox", emoji: "📦" },
  shopOrder: {
    phosphor: "Receipt",
    sfSymbol: "receipt",
    sameGlyphAs: "expense",
    emoji: "🧾",
  },
  sourceTransactionRecord: {
    phosphor: "FileText",
    sfSymbol: "doc.text",
    emoji: "🧾",
  },
  spendingCategory: {
    phosphor: "ChartPieSlice",
    sfSymbol: "chart.pie",
    emoji: "🏷️",
  },
  task: { phosphor: "ListChecks", sfSymbol: "checklist", emoji: "✅" },
  transactionImport: { phosphor: "Files", sfSymbol: "tray.full", emoji: "📥" },
  usdaFood: { phosphor: "BowlFood", sfSymbol: "leaf.fill", emoji: "🍎" },
  vendor: { phosphor: "Storefront", sfSymbol: "storefront", emoji: "🏪" },
  vendorAccount: { phosphor: "Key", sfSymbol: "person.badge.key", emoji: "🔑" },

  // ── Wayfinding domains and app sections ────────────────────────────────
  today: { phosphor: "SunHorizon", sfSymbol: "sun.horizon" },
  work: { phosphor: "Pulse", sfSymbol: "waveform.path.ecg" },
  calendar: { phosphor: "CalendarBlank", sfSymbol: "calendar" },
  rankings: { phosphor: "Trophy", sfSymbol: "trophy" },
  cook: {
    phosphor: "CookingPot",
    sfSymbol: "frying.pan",
    sameGlyphAs: ["meal", "recipe"],
  },
  pantry: {
    phosphor: "Warehouse",
    sfSymbol: "shippingbox",
    sameGlyphAs: "shipment",
  },
  plan: { phosphor: "Kanban", sfSymbol: "hammer", sameGlyphAs: "project" },
  garden: { phosphor: "Plant", sfSymbol: "leaf", sameGlyphAs: "planting" },
  house: { phosphor: "House", sfSymbol: "house" },
  purchases: { phosphor: "ShoppingBag", sfSymbol: "bag" },
  finance: {
    phosphor: "CreditCard",
    sfSymbol: "creditcard",
    sameGlyphAs: "financialTransaction",
  },
  records: { phosphor: "Database", sfSymbol: "cylinder.split.1x2" },
  system: { phosphor: "Gauge", sfSymbol: "gauge.with.dots.needle.33percent" },
  graph: {
    phosphor: "Graph",
    sfSymbol: "point.3.connected.trianglepath.dotted",
  },
  labels: { phosphor: "QrCode", sfSymbol: "qrcode" },
  docs: { phosphor: "BookOpenText", sfSymbol: "book.pages" },
  insights: { phosphor: "Lightbulb", sfSymbol: "lightbulb" },
  cashFlow: { phosphor: "ChartLine", sfSymbol: "chart.xyaxis.line" },
  contributions: { phosphor: "HandCoins", sfSymbol: "person.2.circle" },
  rules: { phosphor: "Scales", sfSymbol: "scalemass" },
  pipelines: { phosphor: "FlowArrow", sfSymbol: "arrow.triangle.branch" },
  infrastructure: { phosphor: "Cpu", sfSymbol: "server.rack" },
  schema: { phosphor: "TreeStructure", sfSymbol: "list.bullet.indent" },
  shoppingList: { phosphor: "Basket", sfSymbol: "basket" },
  whatCanIMake: { phosphor: "Sparkle", sfSymbol: "sparkles" },
  sources: { phosphor: "TrayArrowDown", sfSymbol: "tray.and.arrow.down" },
  quality: { phosphor: "SealCheck", sfSymbol: "checkmark.seal" },
  designSystem: { phosphor: "Swatches", sfSymbol: "swatchpalette" },
  handled: { phosphor: "Archive", sfSymbol: "archivebox" },

  // ── Actions ────────────────────────────────────────────────────────────
  add: { phosphor: "Plus", sfSymbol: "plus" },
  decrement: { phosphor: "Minus", sfSymbol: "minus" },
  close: { phosphor: "X", sfSymbol: "xmark" },
  clear: { phosphor: "XCircle", sfSymbol: "xmark.circle.fill" },
  check: { phosphor: "Check", sfSymbol: "checkmark" },
  approve: { phosphor: "CheckCircle", sfSymbol: "checkmark.circle" },
  delete: { phosphor: "Trash", sfSymbol: "trash" },
  remove: { phosphor: "MinusCircle", sfSymbol: "minus.circle.fill" },
  edit: { phosphor: "PencilSimple", sfSymbol: "pencil" },
  note: {
    phosphor: "NotePencil",
    sfSymbol: "square.and.pencil",
    sameGlyphAs: "gardenEntry",
  },
  copy: { phosphor: "Copy", sfSymbol: "doc.on.doc" },
  paste: { phosphor: "ClipboardText", sfSymbol: "doc.on.clipboard" },
  search: { phosphor: "MagnifyingGlass", sfSymbol: "magnifyingglass" },
  zoomIn: { phosphor: "MagnifyingGlassPlus", sfSymbol: "plus.magnifyingglass" },
  zoomOut: {
    phosphor: "MagnifyingGlassMinus",
    sfSymbol: "minus.magnifyingglass",
  },
  filter: {
    phosphor: "Funnel",
    sfSymbol: "line.3.horizontal.decrease.circle",
  },
  sort: { phosphor: "ArrowsDownUp", sfSymbol: "arrow.up.arrow.down" },
  sortAscending: { phosphor: "SortAscending" },
  sortDescending: { phosphor: "SortDescending" },
  moveUp: { phosphor: "ArrowUp", sfSymbol: "arrow.up" },
  moveDown: { phosphor: "ArrowDown", sfSymbol: "arrow.down" },
  back: { phosphor: "ArrowLeft", sfSymbol: "arrow.left" },
  forward: { phosphor: "ArrowRight", sfSymbol: "arrow.right" },
  open: { phosphor: "ArrowUpRight", sfSymbol: "arrow.up.right" },
  externalLink: {
    phosphor: "ArrowSquareOut",
    sfSymbol: "arrow.up.right.square",
  },
  openInBrowser: { sfSymbol: "safari" },
  newWindow: {
    phosphor: "AppWindow",
    sfSymbol: "macwindow.badge.plus",
    sameGlyphAs: "deviceInstall",
  },
  share: { phosphor: "Export", sfSymbol: "square.and.arrow.up" },
  download: { phosphor: "DownloadSimple", sfSymbol: "square.and.arrow.down" },
  upload: { phosphor: "UploadSimple", sfSymbol: "icloud.and.arrow.up" },
  fileImport: { phosphor: "FileArrowUp", sfSymbol: "doc.badge.arrow.up" },
  print: { phosphor: "Printer", sfSymbol: "printer" },
  refresh: { phosphor: "ArrowClockwise", sfSymbol: "arrow.clockwise" },
  sync: {
    phosphor: "ArrowsClockwise",
    sfSymbol: "arrow.triangle.2.circlepath",
  },
  reset: {
    phosphor: "ArrowCounterClockwise",
    sfSymbol: "arrow.counterclockwise",
  },
  undo: { phosphor: "ArrowUUpLeft", sfSymbol: "arrow.uturn.backward" },
  redo: { phosphor: "ArrowUUpRight", sfSymbol: "arrow.uturn.forward" },
  merge: { phosphor: "ArrowsMerge", sfSymbol: "arrow.triangle.merge" },
  split: {
    phosphor: "ArrowsSplit",
    sfSymbol: "arrow.triangle.branch",
    sameGlyphAs: "pipelines",
  },
  transfer: {
    phosphor: "ArrowsLeftRight",
    sfSymbol: "arrow.left.arrow.right",
    sameGlyphAs: ["ledgerTransfer", "financialTransaction"],
  },
  link: { phosphor: "Link", sfSymbol: "link" },
  unlink: { phosphor: "LinkBreak" },
  pin: { phosphor: "PushPin", sfSymbol: "pin" },
  unpin: { phosphor: "PushPinSlash", sfSymbol: "pin.slash" },
  lock: { phosphor: "Lock", sfSymbol: "lock" },
  unlock: { phosphor: "LockOpen", sfSymbol: "lock.open" },
  show: { phosphor: "Eye", sfSymbol: "eye" },
  hide: { phosphor: "EyeSlash", sfSymbol: "eye.slash" },
  maximize: {
    phosphor: "ArrowsOutSimple",
    sfSymbol: "arrow.up.left.and.arrow.down.right",
  },
  expandAll: { phosphor: "CornersOut" },
  collapseAll: { phosphor: "CornersIn" },
  collapse: { phosphor: "ArrowsInLineVertical" },
  play: { phosphor: "Play", sfSymbol: "play" },
  pause: { phosphor: "Pause", sfSymbol: "pause" },
  stop: { phosphor: "StopCircle", sfSymbol: "stop.circle" },
  send: { phosphor: "PaperPlaneTilt", sfSymbol: "paperplane" },
  signIn: { phosphor: "SignIn" },
  signOut: { phosphor: "SignOut" },
  scan: { phosphor: "Scan", sfSymbol: "viewfinder" },
  scanBarcode: {
    phosphor: "Barcode",
    sfSymbol: "barcode.viewfinder",
    sameGlyphAs: "product",
  },
  recognizeText: { sfSymbol: "text.viewfinder" },
  camera: { phosphor: "Camera", sfSymbol: "camera" },
  addPhoto: { phosphor: "CameraPlus", sfSymbol: "photo.badge.plus" },
  importPhotos: { sfSymbol: "photo.badge.arrow.down" },
  addToCalendar: { phosphor: "CalendarPlus", sfSymbol: "calendar.badge.plus" },
  addToStack: { phosphor: "StackPlus" },
  removeFromStack: { phosphor: "StackMinus" },
  addFolder: { phosphor: "FolderSimplePlus" },
  cutOut: { phosphor: "Scissors", sfSymbol: "scissors" },
  describeImage: { phosphor: "TextAa", sfSymbol: "text.below.photo" },
  convert: { phosphor: "Calculator", sfSymbol: "function" },
  dragHandle: { phosphor: "DotsSixVertical", sfSymbol: "line.3.horizontal" },
  more: { phosphor: "DotsThree", sfSymbol: "ellipsis" },
  options: { phosphor: "SlidersHorizontal", sfSymbol: "slider.horizontal.3" },
  settings: { phosphor: "Gear", sfSymbol: "gearshape" },
  sidebar: { phosphor: "SidebarSimple", sfSymbol: "sidebar.left" },
  inspector: { phosphor: "Sidebar", sfSymbol: "sidebar.trailing" },
  focus: { phosphor: "Crosshair", sfSymbol: "scope" },
  selectTool: { phosphor: "Cursor" },
  panTool: { phosphor: "Hand" },
  explore: {
    phosphor: "Compass",
    sfSymbol: "safari",
    sameGlyphAs: "openInBrowser",
  },
  minimap: { phosphor: "MapTrifold", sfSymbol: "map" },
  cluster: { phosphor: "CirclesThree" },
  path: { phosphor: "Path" },
  appearance: { phosphor: "Palette", sfSymbol: "paintpalette" },

  // ── Direction and disclosure ───────────────────────────────────────────
  chevronDown: { phosphor: "CaretDown", sfSymbol: "chevron.down" },
  chevronUp: { phosphor: "CaretUp", sfSymbol: "chevron.up" },
  chevronLeft: { phosphor: "CaretLeft", sfSymbol: "chevron.backward" },
  chevronRight: { phosphor: "CaretRight", sfSymbol: "chevron.forward" },
  savedView: { phosphor: "Bookmark", sfSymbol: "bookmark" },
  adjust: { phosphor: "PlusMinus", sfSymbol: "plus.forwardslash.minus" },
  primary: { phosphor: "Star", sfSymbol: "star" },

  // ── Status ─────────────────────────────────────────────────────────────
  success: {
    phosphor: "CheckCircle",
    sfSymbol: "checkmark.circle.fill",
    sameGlyphAs: "approve",
  },
  failure: {
    phosphor: "XCircle",
    sfSymbol: "xmark.octagon",
    sameGlyphAs: "clear",
  },
  warning: { phosphor: "Warning", sfSymbol: "exclamationmark.triangle" },
  error: { phosphor: "WarningCircle", sfSymbol: "exclamationmark.circle" },
  info: { phosphor: "Info", sfSymbol: "info.circle" },
  unknown: { phosphor: "Question", sfSymbol: "questionmark.circle" },
  unfiled: { phosphor: "FolderSimpleDashed", sfSymbol: "questionmark.folder" },
  pending: { phosphor: "Clock", sfSymbol: "clock" },
  time: { phosphor: "Timer", sfSymbol: "timer" },
  overdue: { phosphor: "CalendarX", sfSymbol: "clock.badge.exclamationmark" },
  history: {
    phosphor: "ClockCounterClockwise",
    sfSymbol: "clock.arrow.circlepath",
  },
  waiting: { phosphor: "Hourglass", sfSymbol: "hourglass" },
  notStarted: { phosphor: "CircleDashed", sfSymbol: "circle.dashed" },
  inProgress: { phosphor: "CircleHalf", sfSymbol: "circle.lefthalf.filled" },
  incomplete: { phosphor: "Circle", sfSymbol: "circle" },
  checkbox: { phosphor: "Square", sfSymbol: "square" },
  checkboxChecked: { phosphor: "CheckSquare", sfSymbol: "checkmark.square" },
  paused: { phosphor: "PauseCircle", sfSymbol: "pause.circle" },
  blocked: { phosphor: "Prohibit", sfSymbol: "nosign" },
  excluded: {
    phosphor: "MinusCircle",
    sfSymbol: "minus.circle",
    sameGlyphAs: "remove",
  },
  verified: {
    phosphor: "SealCheck",
    sfSymbol: "checkmark.seal",
    sameGlyphAs: "quality",
  },
  security: { phosphor: "ShieldCheck", sfSymbol: "checkmark.shield" },
  risk: { phosphor: "ShieldWarning", sfSymbol: "exclamationmark.shield" },
  offline: { phosphor: "WifiSlash", sfSymbol: "wifi.slash" },
  loading: { phosphor: "CircleNotch" },
  inherited: {
    phosphor: "ArrowBendDownRight",
    sfSymbol: "arrow.turn.down.right",
  },
  update: { phosphor: "ArrowCircleDown", sfSymbol: "arrow.down.app" },
  noMatch: { phosphor: "QuestionMark", sfSymbol: "camera.metering.unknown" },
  noLocation: { phosphor: "MapPinLine", sfSymbol: "mappin.slash" },
  brokenImage: {
    phosphor: "ImageBroken",
    sfSymbol: "photo.badge.exclamationmark",
  },
  calendarProblem: {
    phosphor: "CalendarX",
    sfSymbol: "calendar.badge.exclamationmark",
    sameGlyphAs: "overdue",
  },
  emptySlot: { phosphor: "SelectionSlash", sfSymbol: "square.dashed" },
  valuePresent: {
    phosphor: "Circle",
    sfSymbol: "circle.fill",
    sameGlyphAs: "incomplete",
  },

  // ── Concepts ───────────────────────────────────────────────────────────
  ai: {
    phosphor: "Sparkle",
    sfSymbol: "sparkles",
    sameGlyphAs: "whatCanIMake",
  },
  agent: {
    phosphor: "Robot",
    sfSymbol: "sparkles",
    sameGlyphAs: ["run", "ai"],
  },
  thinking: { phosphor: "Brain", sfSymbol: "brain" },
  notification: { phosphor: "Bell", sfSymbol: "bell" },
  flagged: { phosphor: "Flag", sfSymbol: "flag" },
  attachment: { phosphor: "Paperclip", sfSymbol: "paperclip" },
  debug: { phosphor: "Bug", sfSymbol: "ladybug" },
  code: {
    phosphor: "Code",
    sfSymbol: "chevron.left.forwardslash.chevron.right",
  },
  terminal: { phosphor: "Terminal", sfSymbol: "terminal" },
  experiment: { phosphor: "Flask", sfSymbol: "testtube.2" },
  maintenance: { phosphor: "Wrench", sfSymbol: "wrench.and.screwdriver" },
  repair: { phosphor: "Bandaids", sfSymbol: "bandage" },
  emailImport: { phosphor: "EnvelopeOpen", sfSymbol: "envelope.open" },
  automation: { phosphor: "Lightning", sfSymbol: "bolt" },
  health: {
    phosphor: "Heartbeat",
    sfSymbol: "waveform.path.ecg",
    sameGlyphAs: "work",
  },
  activity: {
    phosphor: "Pulse",
    sfSymbol: "waveform.path",
    sameGlyphAs: "work",
  },
  breakdown: { phosphor: "ChartBar", sfSymbol: "chart.bar" },
  trend: { phosphor: "TrendUp", sfSymbol: "chart.line.uptrend.xyaxis" },
  hierarchy: {
    phosphor: "TreeStructure",
    sfSymbol: "list.bullet.indent",
    sameGlyphAs: "schema",
  },
  flow: {
    phosphor: "FlowArrow",
    sfSymbol: "arrow.triangle.branch",
    sameGlyphAs: "pipelines",
  },
  branch: {
    phosphor: "GitBranch",
    sfSymbol: "arrow.triangle.branch",
    sameGlyphAs: "split",
  },
  variant: {
    phosphor: "GitFork",
    sfSymbol: "arrow.triangle.branch",
    sameGlyphAs: "split",
  },
  computed: {
    phosphor: "Function",
    sfSymbol: "function",
    sameGlyphAs: "convert",
  },
  equals: { phosphor: "Equals", sfSymbol: "equal.circle" },
  person: { phosphor: "User", sfSymbol: "person" },
  people: {
    phosphor: "Users",
    sfSymbol: "person.2",
    sameGlyphAs: "ledgerParty",
  },
  account: { phosphor: "UserCircle", sfSymbol: "person.crop.circle" },
  portrait: {
    phosphor: "IdentificationBadge",
    sfSymbol: "person.crop.rectangle",
  },
  household: { phosphor: "Couch", sfSymbol: "sofa" },
  web: { phosphor: "Globe", sfSymbol: "globe" },
  mobile: {
    phosphor: "DeviceMobile",
    sfSymbol: "iphone",
    sameGlyphAs: "device",
  },
  laptop: { phosphor: "Laptop", sfSymbol: "laptopcomputer" },
  desktop: { phosphor: "Desktop", sfSymbol: "desktopcomputer" },
  app: { phosphor: "AppWindow", sfSymbol: "app", sameGlyphAs: "deviceInstall" },
  window: { phosphor: "AppWindow", sfSymbol: "macwindow", sameGlyphAs: "app" },
  server: {
    phosphor: "HardDrives",
    sfSymbol: "server.rack",
    sameGlyphAs: "infrastructure",
  },
  integration: { phosphor: "Plug", sfSymbol: "powerplug" },
  key: { phosphor: "Key", sfSymbol: "key", sameGlyphAs: "vendorAccount" },
  systemTheme: {
    phosphor: "Monitor",
    sfSymbol: "circle.lefthalf.filled",
    sameGlyphAs: "inProgress",
  },
  lightTheme: { phosphor: "Sun", sfSymbol: "sun.max" },
  darkTheme: { phosphor: "Moon", sfSymbol: "moon" },
  nightMode: { phosphor: "MoonStars", sfSymbol: "moon.stars" },
  emoji: { phosphor: "Smiley", sfSymbol: "face.smiling" },
  text: { phosphor: "TextT", sfSymbol: "textformat" },
  number: { phosphor: "Hash", sfSymbol: "number" },
  boolean: { phosphor: "ToggleLeft", sfSymbol: "switch.2" },
  choice: { phosphor: "ListBullets", sfSymbol: "list.bullet.circle" },
  structured: { phosphor: "BracketsCurly", sfSymbol: "curlybraces" },
  tags: { phosphor: "TagChevron", sfSymbol: "tag.square" },
  identifier: { phosphor: "Fingerprint", sfSymbol: "number.square" },
  alias: { phosphor: "Quotes", sfSymbol: "quote.opening" },
  brand: { phosphor: "Seal", sfSymbol: "seal" },
  created: {
    phosphor: "CalendarPlus",
    sfSymbol: "calendar.badge.plus",
    sameGlyphAs: "addToCalendar",
  },
  acquisitionOrigin: { phosphor: "Gift", sfSymbol: "gift" },
  packageForm: { phosphor: "CubeFocus", sfSymbol: "shippingbox.circle" },
  date: {
    phosphor: "CalendarBlank",
    sfSymbol: "calendar",
    sameGlyphAs: "calendar",
  },
  scheduled: {
    phosphor: "CalendarCheck",
    sfSymbol: "calendar.badge.checkmark",
  },
  photos: { phosphor: "Images", sfSymbol: "photo.on.rectangle.angled" },
  pdf: { phosphor: "FilePdf", sfSymbol: "doc.richtext" },
  document: {
    phosphor: "FileText",
    sfSymbol: "doc.text",
    sameGlyphAs: "sourceTransactionRecord",
  },
  archive: {
    phosphor: "FileArchive",
    sfSymbol: "archivebox",
    sameGlyphAs: "handled",
  },
  evidence: {
    phosphor: "FileMagnifyingGlass",
    sfSymbol: "doc.text.magnifyingglass",
  },
  inbox: {
    phosphor: "TrayArrowDown",
    sfSymbol: "tray.and.arrow.down",
    sameGlyphAs: "sources",
  },
  outbox: { phosphor: "TrayArrowUp", sfSymbol: "tray.and.arrow.up" },
  unsorted: { phosphor: "Tray", sfSymbol: "tray" },
  stack: { phosphor: "Stack", sfSymbol: "square.stack.3d.up" },
  item: {
    phosphor: "Package",
    sfSymbol: "shippingbox",
    sameGlyphAs: ["inventory", "shipment"],
  },
  receipt: {
    phosphor: "Receipt",
    sfSymbol: "receipt",
    sameGlyphAs: "shopOrder",
  },
  money: { phosphor: "CurrencyDollar", sfSymbol: "dollarsign" },
  income: { phosphor: "Money", sfSymbol: "banknote" },
  fee: {
    phosphor: "Coins",
    sfSymbol: "dollarsign.circle",
    sameGlyphAs: "expense",
  },
  interest: { phosphor: "Percent", sfSymbol: "percent" },
  tax: {
    phosphor: "Percent",
    sfSymbol: "percent",
    sameGlyphAs: "interest",
  },
  discount: {
    phosphor: "Tag",
    sfSymbol: "tag",
    sameGlyphAs: "productCategory",
  },
  tip: {
    phosphor: "Heart",
    sfSymbol: "heart",
    sameGlyphAs: "wishlistItem",
  },
  refund: {
    phosphor: "ArrowUUpLeft",
    sfSymbol: "arrow.uturn.left",
    sameGlyphAs: "undo",
  },
  cardPayment: {
    phosphor: "CreditCard",
    sfSymbol: "creditcard",
    sameGlyphAs: "finance",
  },
  reimbursement: {
    phosphor: "HandCoins",
    sfSymbol: "dollarsign.arrow.circlepath",
    sameGlyphAs: "contributions",
  },
  wallet: { phosphor: "Wallet", sfSymbol: "wallet.bifold" },
  building: { phosphor: "Buildings", sfSymbol: "building.2" },
  other: { phosphor: "DotsThreeCircle", sfSymbol: "ellipsis.circle" },
  discovery: { phosphor: "Binoculars", sfSymbol: "binoculars" },
  manual: { phosphor: "HandPointing", sfSymbol: "hand.point.up.left" },
  sweep: { phosphor: "Broom", sfSymbol: "wind" },
  harvest: {
    phosphor: "Basket",
    sfSymbol: "basket",
    sameGlyphAs: "shoppingList",
  },
  target: { phosphor: "Target", sfSymbol: "target" },
  table: { phosphor: "Table", sfSymbol: "tablecells" },
  cards: { phosphor: "Cards", sfSymbol: "rectangle.grid.1x2" },
  grid: { phosphor: "GridFour", sfSymbol: "square.grid.2x2" },
  contactSheet: { phosphor: "GridNine", sfSymbol: "square.grid.3x3" },
  list: { phosphor: "List", sfSymbol: "list.bullet" },
  rows: { phosphor: "Rows", sfSymbol: "rectangle.split.1x2" },
  overlap: {
    phosphor: "IntersectSquare",
    sfSymbol: "square.on.square.intersection.dashed",
  },
  partial: {
    phosphor: "Intersect",
    sfSymbol: "circle.lefthalf.filled",
    sameGlyphAs: "inProgress",
  },
  layout: { phosphor: "Layout", sfSymbol: "rectangle.3.group" },
  outline: {
    phosphor: "ListDashes",
    sfSymbol: "list.bullet.indent",
    sameGlyphAs: "schema",
  },
  nextStep: { phosphor: "Signpost", sfSymbol: "signpost.right" },

  // ── Household domains (product categories, location types, units, meals) ─
  food: { phosphor: "ForkKnife", sfSymbol: "fork.knife" },
  books: { phosphor: "Books", sfSymbol: "books.vertical" },
  music: { phosphor: "VinylRecord", sfSymbol: "music.note" },
  tools: { phosphor: "Wrench", sfSymbol: "wrench", sameGlyphAs: "maintenance" },
  toolConsumables: { phosphor: "Disc", sfSymbol: "opticaldisc" },
  toolAccessories: {
    phosphor: "Gear",
    sfSymbol: "gearshape",
    sameGlyphAs: "settings",
  },
  storage: {
    phosphor: "Archive",
    sfSymbol: "archivebox",
    sameGlyphAs: "handled",
  },
  hardware: { phosphor: "Nut", sfSymbol: "bolt", sameGlyphAs: "automation" },
  electronics: {
    phosphor: "Cpu",
    sfSymbol: "cpu",
    sameGlyphAs: "infrastructure",
  },
  software: { phosphor: "AppStoreLogo", sfSymbol: "app.badge.checkmark" },
  supplies: { phosphor: "Toolbox", sfSymbol: "shippingbox.and.arrow.backward" },
  apparel: { phosphor: "TShirt", sfSymbol: "tshirt" },
  services: { phosphor: "Handshake", sfSymbol: "person.2.wave.2" },
  room: { phosphor: "House", sfSymbol: "house", sameGlyphAs: "house" },
  area: {
    phosphor: "SquaresFour",
    sfSymbol: "square.grid.2x2",
    sameGlyphAs: "grid",
  },
  bag: { phosphor: "ShoppingBag", sfSymbol: "bag", sameGlyphAs: "purchases" },
  shelf: {
    phosphor: "Stack",
    sfSymbol: "square.stack.3d.up",
    sameGlyphAs: "stack",
  },
  drawer: {
    phosphor: "FileArchive",
    sfSymbol: "archivebox",
    sameGlyphAs: ["archive", "handled"],
  },
  cabinet: { phosphor: "Cube", sfSymbol: "cube" },
  bed: { phosphor: "Plant", sfSymbol: "leaf", sameGlyphAs: "planting" },
  planter: { phosphor: "Flower", sfSymbol: "camera.macro" },
  furniture: { phosphor: "Armchair", sfSymbol: "chair.lounge" },
  weight: { phosphor: "Scales", sfSymbol: "scalemass", sameGlyphAs: "rules" },
  volume: { phosphor: "Drop", sfSymbol: "drop" },
  calories: { phosphor: "Flame", sfSymbol: "flame" },
  protein: { phosphor: "Fish", sfSymbol: "fish" },
  carbs: { phosphor: "Grains", sfSymbol: "fork.knife", sameGlyphAs: "food" },
  fat: { phosphor: "DropHalf", sfSymbol: "drop.halffull" },
  fiber: { phosphor: "Carrot", sfSymbol: "carrot", sameGlyphAs: "ingredient" },
  coaching: { phosphor: "Target", sfSymbol: "target", sameGlyphAs: "target" },
  sleep: { phosphor: "Bed", sfSymbol: "bed.double" },
  sleepStages: {
    phosphor: "MoonStars",
    sfSymbol: "moon.zzz",
    sameGlyphAs: "nightMode",
  },
  steps: { phosphor: "Footprints", sfSymbol: "figure.walk" },
  activeEnergy: { phosphor: "PersonSimpleRun", sfSymbol: "figure.run" },
  exercise: { phosphor: "Barbell", sfSymbol: "dumbbell" },
  energyExpenditure: {
    phosphor: "Speedometer",
    sfSymbol: "flame.gauge.open",
  },
  heartRate: {
    phosphor: "Heart",
    sfSymbol: "heart",
    sameGlyphAs: "wishlistItem",
  },
  heartRateVariability: {
    phosphor: "WaveSine",
    sfSymbol: "waveform.path.ecg.rectangle",
  },
  bodyComposition: {
    phosphor: "PersonArmsSpread",
    sfSymbol: "figure.arms.open",
  },
  transitTime: {
    phosphor: "ClockCountdown",
    sfSymbol: "truck.box.badge.clock",
  },
  temperature: { phosphor: "Thermometer", sfSymbol: "thermometer.medium" },
  length: { phosphor: "Ruler", sfSymbol: "ruler" },
  shapes: { phosphor: "Shapes", sfSymbol: "square.on.circle" },
  breakfast: {
    phosphor: "SunHorizon",
    sfSymbol: "sun.horizon",
    sameGlyphAs: "today",
  },
  brunch: { phosphor: "Bread", sfSymbol: "birthday.cake" },
  lunch: { phosphor: "Sun", sfSymbol: "sun.max", sameGlyphAs: "lightTheme" },
  dinner: { phosphor: "Moon", sfSymbol: "moon", sameGlyphAs: "darkTheme" },
  snack: { phosphor: "Cookie", sfSymbol: "takeoutbag.and.cup.and.straw" },
  dessert: { phosphor: "IceCream", sfSymbol: "birthday.cake.fill" },
  drink: { phosphor: "Coffee", sfSymbol: "cup.and.saucer" },

  // ── Project trades ─────────────────────────────────────────────────────
  planning: {
    phosphor: "ClipboardText",
    sfSymbol: "list.clipboard",
    sameGlyphAs: "paste",
  },
  demolition: { phosphor: "Trash", sfSymbol: "trash", sameGlyphAs: "delete" },
  construction: {
    phosphor: "Hammer",
    sfSymbol: "hammer",
    sameGlyphAs: "project",
  },
  drywall: { phosphor: "Square", sfSymbol: "square", sameGlyphAs: "checkbox" },
  electrical: {
    phosphor: "Lightning",
    sfSymbol: "bolt",
    sameGlyphAs: "automation",
  },
  plumbing: { phosphor: "Drop", sfSymbol: "drop", sameGlyphAs: "volume" },
  mechanical: { phosphor: "Fan", sfSymbol: "fan" },
  cabinetry: {
    phosphor: "Archive",
    sfSymbol: "archivebox",
    sameGlyphAs: "handled",
  },
  countertop: { phosphor: "Rectangle", sfSymbol: "rectangle" },
  flooring: {
    phosphor: "GridNine",
    sfSymbol: "square.grid.3x3",
    sameGlyphAs: "contactSheet",
  },
  millwork: { phosphor: "Ruler", sfSymbol: "ruler", sameGlyphAs: "length" },
  finishes: { phosphor: "PaintRoller", sfSymbol: "paintbrush.pointed" },
  appliances: { phosphor: "Oven", sfSymbol: "oven" },
  landscaping: { phosphor: "Tree", sfSymbol: "tree" },
  logistics: {
    phosphor: "Truck",
    sfSymbol: "truck.box",
    sameGlyphAs: "shipment",
  },
  metalworking: {
    phosphor: "Wrench",
    sfSymbol: "wrench.adjustable",
    sameGlyphAs: "maintenance",
  },
  crafts: {
    phosphor: "Palette",
    sfSymbol: "paintpalette",
    sameGlyphAs: "appearance",
  },
  auto: { phosphor: "Car", sfSymbol: "car" },
  travel: { phosphor: "AirplaneTilt", sfSymbol: "airplane" },

  // ── Outing kinds ───────────────────────────────────────────────────────
  concert: { phosphor: "MusicNotes", sfSymbol: "music.note.list" },
  festival: { phosphor: "Tent", sfSymbol: "tent" },
  comedy: {
    phosphor: "Smiley",
    sfSymbol: "face.smiling",
    sameGlyphAs: "emoji",
  },
  theater: { phosphor: "MaskHappy", sfSymbol: "theatermasks" },
  sports: { phosphor: "Basketball", sfSymbol: "sportscourt" },

  // ── Shared attribute concepts (after entries they alias) ───────────────
  kind: {
    phosphor: "Shapes",
    sfSymbol: "square.on.circle",
    sameGlyphAs: "shapes",
  },
  commodity: {
    phosphor: "Grains",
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
  readonly phosphor: string;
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
