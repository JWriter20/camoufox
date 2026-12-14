/**
 * Launch-option assembly, the twin of utils.py: launchOptions() must return what
 * launch_options() does (tests/launch-golden.test.ts). `utilsDeps` holds what the
 * Python tests monkeypatch.
 */
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { inspect } from "node:util";
import { ensureModel } from "fpgen-js";
import { UAParser } from "ua-parser-js";
import { addDefaultAddons, confirmPaths, type DefaultAddon } from "./addons.js";
import * as coherence from "./coherence.js";
import * as cpuAffinity from "./cpu_affinity.js";
import { hasDisplay, largestDisplay } from "./display.js";
import {
	applyDisplayProfile,
	type DisplayProfileOption,
} from "./display_profile.js";
import {
	InvalidOS,
	InvalidPropertyType,
	NonFirefoxFingerprint,
	UnknownIPLocation,
} from "./exceptions.js";
import {
	BASELINE_TASKBAR_HEIGHT,
	type Box,
	clampScreenToDisplay,
	clampWindowDimensions,
	clampWindowPosition,
	drawScreen,
	drawVoiceConfig,
	dropAudioSeed,
	fitWindowToCallerScreen,
	fixHardwareConcurrency,
	fixNavigatorArch,
	followBaselineProtection,
	fontUnitFamilies,
	fromFpgen,
	fromPreset,
	generateFingerprint,
	generateRandomFontSubset,
	generateRandomVoiceSubset,
	getRandomPreset,
	identitySalt,
	identitySeed,
	loadOsFonts,
	placeWindow,
	raiseScreenToModernFloor,
	Screen,
	screenFloor,
	setCpuDefault,
	setHostIpv6Default,
	setLocationSettingDefault,
	setMediaDevicesDefaults,
	setOutputLatencyDefault,
	setWindowsAliasLoadDefault,
	targetOsFromPlatform,
	VIEWPORT_WINDOW_CHROME,
	WINDOWS_11_MARKER_FONTS,
} from "./fingerprints.js";
import { allowGeoip, geoipAllowed, getGeolocation } from "./geolocation.js";
import {
	GPU_PREFS,
	GpuDisplay,
	headlessRenderNode,
	proveGpu,
	selectGpu,
} from "./gpudisplay.js";
import {
	addCanvasPlaceholder,
	type Gpu,
	hasCanvasPlaceholder,
	hostGpu,
	setWebgpu,
} from "./host_rendering.js";
import { type HumanizeSetting, normalize } from "./humanize.js";
import {
	type ProxyConfig,
	ProxyHelper,
	proxyAuthEnv,
	proxyAuthInitScript,
	publicIP,
	publicIPv6,
	socks5Auth,
	validIPv4,
	validIPv6,
} from "./ip.js";
import { handleLocales } from "./locales.js";
import { type Managed, managedRequest } from "./managed.js";
import {
	INSTALL_DIR,
	LAUNCHER_CONSTANTS,
	loadDataFile,
	OS_NAME,
	userCacheDir,
} from "./paths.js";
import {
	buildFile,
	effectiveVersionMin,
	ensureBrowserProfileDir,
	ensureCamoufoxInstalled,
	getPath,
	installedVerStr,
	launchPath,
	resolvedPlaywrightVersionStr,
	selectedLaunchPath,
	Version,
	warnIfPackageOutdated,
} from "./pkgman.js";
import * as pro from "./pro.js";
import { openProfile } from "./pro-profile.js";
import { ProxySession } from "./proxy_session.js";
import {
	comparePyStr,
	formatPyFloatRepr,
	isPlainObject,
	isPyError,
	orjsonDumps,
	PyFloat,
	pyRepr,
	pyStr,
	pyTruthy,
	pyTypeName,
	ValueError,
} from "./pycompat.js";
import { VirtualDisplay } from "./virtdisplay.js";
import {
	FallbackWarning,
	LeakWarning,
	loadWarnings,
	warn,
} from "./warnings.js";
import { firefoxGpus, sampleWebglForScreen, webglForGpu } from "./webgl.js";

type ListOrString = string | string[];

/** The value a persistent profile's prefs.js holds for `pref` (undefined when none). Mirrors Python's saved_pref. */
export function savedPref(
	profileDir: string | undefined,
	pref: string,
): unknown {
	if (!profileDir) return undefined;
	let text: string;
	try {
		text = fs.readFileSync(path.join(profileDir, "prefs.js"), "utf-8");
	} catch {
		return undefined;
	}
	const escaped = pref.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
	const m = new RegExp(`user_pref\\("${escaped}",\\s*(.+?)\\);`).exec(text);
	if (!m) return undefined;
	try {
		return JSON.parse(m[1]);
	} catch {
		return m[1];
	}
}

/** Write a toggle only when on, or to clear a persistent non-stock value. */
export function setTogglePref(
	prefs: Record<string, unknown>,
	pref: string,
	on: boolean,
	stock: unknown,
	toggled: unknown,
	profileDir: string | undefined,
): void {
	if (on) {
		prefs[pref] ??= toggled;
		return;
	}
	const saved = savedPref(profileDir, pref);
	if (saved !== undefined && saved !== stock) prefs[pref] ??= stock;
}

export type TargetOS = "mac" | "win" | "lin";
type EnvVars = Record<string, string | number | boolean>;

/** The OS names Camoufox takes, by target_os key. */
const OS_NAMES = { win: "windows", mac: "macos", lin: "linux" } as const;
export type OsName = (typeof OS_NAMES)[TargetOS];

// Camoufox preferences to cache previous pages and requests
export const CACHE_PREFS: Record<string, any> = LAUNCHER_CONSTANTS.cachePrefs;

// Behind a SOCKS5 proxy with proxy_dns "doh": names are resolved by DoH alone,
// at the resolver Firefox's own DoH rollout uses (docs/proxy-dns.md).
export const PROXY_DOH_PREFS: Record<string, any> =
	LAUNCHER_CONSTANTS.proxyDohPrefs;

/**
 * Whether the dynamic linker can find a system libavcodec, which Linux
 * Firefox loads for H.264 (as Python's ctypes.util.find_library('avcodec')).
 */
function hasSystemAvcodec(): boolean {
	for (const ldconfig of ["/sbin/ldconfig", "/usr/sbin/ldconfig", "ldconfig"]) {
		try {
			const out = execFileSync(ldconfig, ["-p"], {
				encoding: "utf-8",
				stdio: ["ignore", "pipe", "ignore"],
			});
			return /\blibavcodec\.so/.test(out);
		} catch {}
	}
	return true; // cannot tell: do not warn
}

// System colours stock Firefox reports on Windows 10/11 in the light theme,
// where they differ from a Linux host's GTK theme.
export const WINDOWS_UI_COLORS: Readonly<Record<string, string>> =
	LAUNCHER_CONSTANTS.windowsUiColors;
// Prefs whose Firefox default differs between the Windows and Linux builds and
// that a page or the user can observe, at the Windows default (see
// WINDOWS_BEHAVIOUR_PREFS in the Python launcher for each one's reason).
export const WINDOWS_BEHAVIOUR_PREFS: Record<string, any> =
	LAUNCHER_CONSTANTS.windowsBehaviourPrefs;

/** The look-and-feel prefs a headless Linux identity reads (launchOptions). */
export const HEADLESS_DESKTOP: {
	lin: { prefs: Record<string, string | number | boolean> };
} = loadDataFile("headless-desktop.json");

/** Monitor pixels per CSS pixel of the window at the scale it renders at.
 * Linux reports the monitor in pixels at scale 1. On Windows and macOS the
 * host's own scaling is already in the bounds and is not known here, so 1. */
function physicalScale(
	config: Record<string, any>,
	prefs: Record<string, any> = {},
): number {
	if (utilsDeps.osName() !== "lin") return 1;
	// -1 is Firefox's "the system's".
	const pref = Number(prefs["layout.css.devPixelsPerPx"] ?? -1);
	return pref > 0 ? pref : Number(config["window.devicePixelRatio"] || 1);
}

/** The host OS in fonts.json / target_os terms ('mac', 'win', 'lin'). */
function hostOsKey(): TargetOS | null {
	return (
		({ darwin: "mac", win32: "win", linux: "lin" } as Record<string, TargetOS>)[
			process.platform
		] ?? null
	);
}

// navigator.storage.estimate().quota is not a constant: Gecko derives it from
// the disk. GetTemporaryStorageLimit() (dom/quota/ActorsParent.cpp) takes
// nsIFile::GetDiskCapacity() of the storage directory and halves it, then
// QuotaManager::GetGroupLimitForLimit() reports min(that / 5, 10 GiB) to the
// page -- so any disk of 100 GB or more reads back as exactly 10 GiB, and a
// smaller one as its own capacity / 10.
const QUOTA_FIXED_LIMIT_PREF = "dom.quotaManager.temporaryStorage.fixedLimit";
// The pref is a signed 32-bit int in KB. Any value above 50 GiB already reports
// the 10 GiB group cap, so clamping a multi-terabyte disk changes nothing a page
// can see.
const INT32_MAX = 2 ** 31 - 1;

/** shutil.disk_usage(path).total */
function diskTotal(p: string): number {
	const st = fs.statfsSync(p);
	return st.blocks * st.bsize;
}

/**
 * Half the capacity of the disk a stock Firefox profile would live on, in KB.
 *
 * That is the number Gecko's own GetTemporaryStorageLimit() would compute on
 * this machine, and it is what `dom.quotaManager.temporaryStorage.fixedLimit`
 * takes. The disk a stock profile lives on, not the one Playwright's throwaway
 * profile lands on: on a host whose temp directory is a tmpfs, that profile
 * sits on a RAM-sized volume no real Firefox profile would.
 */
function stockProfileDiskCapacityKb(): number | null {
	const home = os.homedir();
	let candidates: string[];
	const osName = utilsDeps.osName();
	if (osName === "win") {
		const appdata = process.env.APPDATA;
		candidates = [appdata ? path.join(appdata, "Mozilla") : home, home];
	} else if (osName === "mac") {
		candidates = [
			path.join(home, "Library", "Application Support", "Firefox"),
			home,
		];
	} else {
		candidates = [path.join(home, ".mozilla"), home];
	}

	for (const candidate of candidates) {
		// The directory only exists if Firefox has ever run here; walk up to the
		// first path that does, which is on the same filesystem anyway.
		let probe = candidate;
		while (!fs.existsSync(probe) && probe !== path.dirname(probe)) {
			probe = path.dirname(probe);
		}
		let total: number;
		try {
			total = utilsDeps.diskTotal(probe);
		} catch {
			continue;
		}
		if (total > 0) {
			return Math.min(Math.floor(Math.floor(total / 2) / 1024), INT32_MAX);
		}
	}
	return null;
}

/**
 * The font.* prefs that make a build for `buildOs` resolve fonts the way stock
 * Firefox does on `targetOs` (font-prefs.json, from all.js by
 * browser/scripts/gen-font-prefs.py): the target's values where they differ,
 * and an empty list for name-lists only the build's platform sets.
 */
function stockFontPrefs(
	targetOs: TargetOS,
	buildOs: TargetOS = "lin",
): Record<string, any> {
	const table: Record<string, Record<string, any>> = loadDataFile(
		"font-prefs.json",
	);
	const target = table[OS_NAMES[targetOs]];
	const build = table[OS_NAMES[buildOs]];
	const prefs: Record<string, any> = {};
	for (const [k, v] of Object.entries(target)) {
		if (build[k] !== v) prefs[k] = v;
	}
	for (const [k, v] of Object.entries(build)) {
		if (!(k in target) && typeof v === "string") prefs[k] = "";
	}
	return prefs;
}

/**
 * Injection points: everything launchOptions() reaches outside this module.
 * Mirrors the names the Python tests monkeypatch on camoufox.utils.
 */
export const utilsDeps = {
	osName: (): TargetOS => OS_NAME,
	installDir: (): string => INSTALL_DIR,
	hostOsKey,
	diskTotal,
	stockProfileDiskCapacityKb,
	hasDisplay,
	largestDisplay,
	getScreenCons: (headless?: boolean) => getScreenCons(headless),
	print: (line: string): void => {
		process.stdout.write(`${line}\n`);
	},
	ensureBrowserProfileDir,
	ensureCamoufoxInstalled,
	addDefaultAddons,
	confirmPaths,
	installedVerStr: () => installedVerStr(),
	effectiveVersionMin,
	resolvedPlaywrightVersionStr,
	getPath,
	launchPath,
	selectedLaunchPath,
	identitySalt,
	identitySeed,
	generateFingerprint: async (
		options: Parameters<typeof generateFingerprint>[0],
	): Promise<Record<string, any>> => {
		// fpgen's model is fetched on first use, like Python's.
		await ensureModel();
		return generateFingerprint(options);
	},
	fromFpgen,
	fromPreset,
	getRandomPreset,
	fixNavigatorArch,
	fixHardwareConcurrency,
	followBaselineProtection,
	clampScreenToDisplay,
	clampWindowDimensions,
	fitWindowToCallerScreen,
	clampWindowPosition,
	raiseScreenToModernFloor,
	generateRandomFontSubset,
	generateRandomVoiceSubset,
	drawVoiceConfig,
	setMediaDevicesDefaults,
	hostGpu,
	headlessRenderNode,
	selectGpu,
	// The WebGL draws read fpgen's model, fetched on first use like Python's.
	firefoxGpus: async (targetOs: string) => {
		await ensureModel();
		return firefoxGpus(targetOs);
	},
	webglForGpu: async (...args: Parameters<typeof webglForGpu>) => {
		await ensureModel();
		return webglForGpu(...args);
	},
	sampleWebglForScreen: async (
		...args: Parameters<typeof sampleWebglForScreen>
	) => {
		await ensureModel();
		return sampleWebglForScreen(...args);
	},
	publicIp: publicIP,
	publicIpv6: publicIPv6,
	getGeolocation,
	validateConfig: (config: Record<string, any>, p?: string | null) =>
		validateConfig(config, p),
	getEnvVars: (config: Record<string, any>, uaOs: string, p?: string | null) =>
		getEnvVars(config, uaOs, p),
};

/*
 * Python-compatible serialisation helpers
 */

/**
 * json.dumps(value, ensure_ascii=True, separators=(',', ':')): compact, every
 * non-ASCII (and DEL) character \u-escaped, floats in Python's repr.
 */
export function pyJsonDumpsAscii(value: unknown): string {
	const encode = (v: unknown): string => {
		if (v === null || v === undefined) return "null";
		if (v === true) return "true";
		if (v === false) return "false";
		if (typeof v === "number") {
			if (Number.isInteger(v)) return String(v);
			if (Number.isNaN(v)) return "NaN";
			if (!Number.isFinite(v)) return v > 0 ? "Infinity" : "-Infinity";
			return formatPyFloatRepr(v);
		}
		if (typeof v === "bigint") return v.toString();
		if (v instanceof PyFloat) return formatPyFloatRepr(v.value);
		if (typeof v === "string") {
			return JSON.stringify(v).replace(
				/[\u007f-￿]/g,
				(c) => `\\u${c.charCodeAt(0).toString(16).padStart(4, "0")}`,
			);
		}
		if (Array.isArray(v)) return `[${v.map(encode).join(",")}]`;
		return `{${Object.entries(v as Record<string, unknown>)
			.map(([k, x]) => `${encode(k)}:${encode(x)}`)
			.join(",")}}`;
	};
	return encode(value);
}

/**
 * orjson.dumps(config): compact, UTF-8, insertion order. JavaScript has one
 * number type, so the Python int/float split is carried the way pycompat
 * carries it: a safe-integer number is an int, a bigint is an int beyond
 * 2**53, a PyFloat is an integral float, and any other number is a float.
 */
export function configJson(value: unknown): string {
	return orjsonDumps(value, false);
}

/** Slice `s` into chunks of `size` code points (Python str slicing). */
function chunkCodePoints(s: string, size: number): string[] {
	// Fast path: no astral characters, so UTF-16 units == code points.
	if (!/[\ud800-\udfff]/.test(s)) {
		const out: string[] = [];
		for (let i = 0; i < s.length; i += size) out.push(s.slice(i, i + size));
		return out;
	}
	const cps = Array.from(s);
	const out: string[] = [];
	for (let i = 0; i < cps.length; i += size) {
		out.push(cps.slice(i, i + size).join(""));
	}
	return out;
}

/*
 * Environment
 */

/**
 * Generates a runtime fontconfig that resolves bundled font paths absolutely.
 * The bundled fonts.conf uses prefix="cwd" relative paths which break when
 * Playwright's working directory differs from the browser install directory.
 * Writes a patched copy to the platform cache dir (deterministic, only
 * regenerated when content changes). This must not live inside the versioned
 * browser bundle: the bundle is commonly baked into an image as root and run
 * as a non-root user, so it is read-only at launch time.
 */
function generateFontconfig(
	fontconfigPath: string,
	executablePath?: string | null,
	osDir?: string | null,
): string {
	// Beside the caller's own binary when they supplied one; see getEnvVars.
	const fontsDir = executablePath
		? path.join(path.dirname(executablePath), "fonts")
		: utilsDeps.getPath("fonts");

	// Which directories this identity's OS may see.
	//
	// fontconfig scans <dir> RECURSIVELY, so the parent must never be named: it
	// would make every other OS's files reachable by the renderer -- hidden by
	// the allowlist for direct lookups, but still candidates for glyph fallback.
	//
	// The bundle stores each face ONCE, in a directory named for the set of
	// OSes that use it (L, M, W, LM, LW, MW, LMW) -- see browser/bundle/fonts/groups.json
	// and browser/scripts/gen-font-groups.py. An OS reads the groups its letter appears
	// in, so nothing has to be hidden after the fact.
	let scanDirs: string[] = [];
	const groupsPath = path.join(fontsDir, "groups.json");
	const osKey = (
		{ linux: "lin", macos: "mac", windows: "win" } as Record<string, string>
	)[osDir ?? ""];
	if (osKey && fs.existsSync(groupsPath)) {
		try {
			const parsed = JSON.parse(fs.readFileSync(groupsPath, "utf-8"));
			const readBy: string[] = parsed?.readBy?.[osKey] ?? [];
			scanDirs = readBy
				.map((g) => path.join(fontsDir, g))
				.filter((d) => isDir(d));
		} catch {
			scanDirs = [];
		}
	}
	if (!scanDirs.length) {
		// Older bundles ship fonts/<os>/ with each OS's set duplicated in full.
		if (osDir && isDir(path.join(fontsDir, osDir))) {
			scanDirs = [path.join(fontsDir, osDir)];
		} else {
			scanDirs = [fontsDir];
		}
	}

	const fontsConfSrc = path.join(fontconfigPath, "fonts.conf");
	let confContent = fs.readFileSync(fontsConfSrc, "utf-8");
	confContent = confContent.replace(
		'<dir prefix="cwd">fonts</dir>',
		scanDirs.map((d) => `<dir>${d}</dir>`).join("\n\t"),
	);

	// INSTALL_DIR is platformdirs' user_cache_dir("camoufox"); see paths.ts.
	const cacheDir = path.join(utilsDeps.installDir(), "fontconfig");
	fs.mkdirSync(cacheDir, { recursive: true });

	const contentHash = createHash("sha256")
		.update(confContent)
		.digest("hex")
		.slice(0, 12);
	const runtimeConf = path.join(cacheDir, `fonts-${contentHash}.conf`);
	if (!fs.existsSync(runtimeConf)) {
		fs.writeFileSync(runtimeConf, confContent);
	}
	return runtimeConf;
}

function isDir(p: string): boolean {
	try {
		return fs.statSync(p).isDirectory();
	} catch {
		return false;
	}
}

/** The camoufox.cfg pref a build with native headless rendering sets. */
const NATIVE_HEADLESS_PREF = "layers.gpu-process.allow-headless";

/**
 * Point a headless="virtual" or "virtual-gpu" launch to headless=true.
 *
 * `display` is the one startVirtualDisplay() started, so a caller's own X
 * display (virtual_display) never warns. Nor does a build whose headless mode
 * can still be told from a window: there the display is the better choice.
 */
export function warnIfVirtualDisplayDeprecated(
	display: VirtualDisplay | null,
	executablePath: string | undefined,
): void {
	if (!display || !executablePath) return;
	let cfg: string;
	try {
		cfg = fs.readFileSync(buildFile(executablePath, "camoufox.cfg"), "utf-8");
	} catch {
		return;
	}
	if (cfg.includes(`defaultPref("${NATIVE_HEADLESS_PREF}", true)`)) {
		warn(loadWarnings().virtual_display_deprecated, "FutureWarning");
	}
}

/**
 * Warn when a caller's own binary is older than their Playwright needs.
 *
 * A managed install below the floor is simply upgraded (pkgman resolves it),
 * but `executable_path` deliberately bypasses that. That leaves the one
 * pairing nothing checks: an old build driven by Playwright >= 1.61, which
 * sends viewport fields the older Juggler schema rejects. Warns rather than
 * raises: the default no-viewport path still works on an old build. A build
 * with no version.json beside it tells us nothing, so it is left alone.
 */
export function warnIfExecutablePredatesPlaywright(
	executablePath?: string | null,
): void {
	if (!executablePath) return;
	let installed: Version;
	try {
		installed = Version.fromPath(path.dirname(executablePath));
	} catch {
		return;
	}

	const required = utilsDeps.effectiveVersionMin();
	if (!installed.lessThan(required)) return;

	warn(
		`The Camoufox build at ${executablePath} is ${installed.build}, but Playwright ` +
			`${utilsDeps.resolvedPlaywrightVersionStr()} needs at least ${required.build}. ` +
			"Contexts created with an explicit viewport will fail with " +
			'"Protocol error (Browser.setDefaultViewport)". Update the build, or pin ' +
			"playwright<1.61.",
		"RuntimeWarning",
	);
}

/**
 * Pass the launcher's Firefox prefs to browser/settings/camoufox.cfg, which applies them
 * at STARTUP (CAMOU_PREFS_1..N, chunked like CAMOU_CONFIG).
 *
 * Playwright's non-persistent launch writes no user.js: firefoxUserPrefs only
 * reach the browser at runtime, through juggler's Browser.enable, after
 * startup. Anything Gecko reads during startup therefore raced or never
 * applied.
 */
export function getPrefEnvVars(
	prefs: Record<string, any>,
): Record<string, string> {
	if (!prefs || !Object.keys(prefs).length) return {};
	// ASCII only: on Windows autoconfig's getenv() reads the environment through
	// the ANSI code page, which would mangle a raw UTF-8 pref value (\u escapes
	// survive it and JSON.parse restores them).
	const data = pyJsonDumpsAscii(prefs);
	const chunkSize = utilsDeps.osName() === "win" ? 2047 : 32767;
	const out: Record<string, string> = {};
	chunkCodePoints(data, chunkSize).forEach((chunk, i) => {
		out[`CAMOU_PREFS_${i + 1}`] = chunk;
	});
	return out;
}

/**
 * Gets the environment variables for Camoufox: the chunked CAMOU_CONFIG, plus
 * the Linux fontconfig pointer.
 *
 * `executablePath` is the caller's own executable, when they supplied one. The
 * bundled fontconfig is read from beside that binary rather than from the
 * managed install, the same way loadProperties() treats properties.json.
 */
export function getEnvVars(
	configMap: Record<string, any>,
	userAgentOs: string,
	executablePath?: string | null,
): EnvVars {
	const envVars: EnvVars = {};
	const configStr = configJson(configMap);

	// Split the config into chunks
	const osName = utilsDeps.osName();
	const chunkSize = osName === "win" ? 2047 : 32767;
	chunkCodePoints(configStr, chunkSize).forEach((chunk, i) => {
		envVars[`CAMOU_CONFIG_${i + 1}`] = chunk;
	});

	if (osName === "lin") {
		// https://github.com/coryking/camoufox/commit/f21eeb2850a74cc104fb57e17e0a2fa27b7a2a28
		// Thanks @coryking
		const directoryMap: Record<string, string> = {
			lin: "linux",
			mac: "macos",
			win: "windows",
		};
		const osDir = directoryMap[userAgentOs] ?? userAgentOs;

		// v150+ uses "fontconfig/" (matching the Go launcher); older bundles
		// shipped "fontconfigs/".
		const bundlePath = (...parts: string[]): string =>
			executablePath
				? path.join(path.dirname(executablePath), ...parts)
				: utilsDeps.getPath(path.join(...parts));

		let fontconfigPath = bundlePath("fontconfig", osDir);
		if (!fs.existsSync(path.join(fontconfigPath, "fonts.conf"))) {
			fontconfigPath = bundlePath("fontconfigs", osDir);
		}

		if (!fs.existsSync(path.join(fontconfigPath, "fonts.conf"))) {
			const err = new Error(
				`fonts.conf not found in ${fontconfigPath}!  Something ain't right with your camoufox bundle.`,
			);
			err.name = "FileNotFoundError";
			throw err;
		}

		envVars.FONTCONFIG_FILE = generateFontconfig(
			fontconfigPath,
			executablePath,
			osDir,
		);
	}

	return envVars;
}

interface PropertyEntry {
	property: string;
	type: string;
	removed?: string;
	min?: number;
}

/**
 * Loads the properties.json file: property -> its entry. An entry with a
 * "removed" field is a key the browser no longer reads; it stays declared so
 * that older libraries, which reject undeclared keys, still launch.
 */
function loadProperties(
	executablePath?: string | null,
): Record<string, PropertyEntry> {
	const propFile = executablePath
		? buildFile(executablePath, "properties.json")
		: utilsDeps.getPath("properties.json");
	const propDict: PropertyEntry[] = JSON.parse(
		fs.readFileSync(propFile, "utf-8"),
	);
	const out: Record<string, PropertyEntry> = {};
	for (const prop of propDict) out[prop.property] = prop;
	return out;
}

/**
 * Validates the config map against the build's properties.json, and lifts a
 * numeric value below its declared `min` up to it.
 */
export function validateConfig(
	configMap: Record<string, any>,
	executablePath?: string | null,
): void {
	const properties = loadProperties(executablePath);

	for (const [key, value] of Object.entries(configMap)) {
		const entry = properties[key];
		if (!entry) {
			if (key === "voices:speechd") {
				LeakWarning.warn("voices_unread");
			}
			utilsDeps.print(`Skipping unknown patch ${key} : ${pyStr(value)}`);
			continue; // Property not supported by this browser version; skip silently
		}
		if (entry.removed !== undefined) {
			utilsDeps.print(
				`Skipping ${key}: removed in ${entry.removed}, it has no effect`,
			);
			continue;
		}
		const expectedType = entry.type;
		if (!validateType(value, expectedType)) {
			throw new InvalidPropertyType(
				`Invalid type for property ${key}. Expected ${expectedType}, got ${pyTypeName(value)}`,
			);
		}

		if (entry.min !== undefined) {
			const n = value instanceof PyFloat ? value.value : Number(value);
			if (n < entry.min) configMap[key] = entry.min;
		}

		if (key === "voices:speechd") {
			validateSpeechdVoices(value);
		}
		if (key === "voices") {
			validateVoices(value);
		}
	}
}

interface LaunchRule {
	target?: string[];
	host?: string[];
	prefs?: Record<string, any>;
	env?: Record<string, string>;
	envPaths?: Record<string, string>;
	envPathsOptional?: Record<string, string>;
	envFromConfig?: Record<string, string>;
	config?: Record<string, any>;
	ldPreload?: string[];
	envCacheDirs?: Record<string, string>;
	exclusive?: boolean;
	warn?: string;
}

/**
 * Applies the prefs and environment variables the build declares in its
 * launch.json. A build that needs a pref or variable set at launch for a
 * feature it compiles in says so there, so the launcher needs no knowledge of
 * any particular build. Most builds ship no launch.json.
 *
 * Each rule may restrict itself to identity OSes (`target`) and host OSes
 * (`host`), both in 'win'/'mac'/'lin' terms. `env` sets variables verbatim,
 * `envPaths` to a file relative to the build's directory, which must exist,
 * `envPathsOptional` likewise but only when the file exists, and
 * `envFromConfig` to the value of a config key when the identity has one.
 * `config` sets config keys. `ldPreload` appends each build-relative
 * library that exists to LD_PRELOAD (appended, never replacing one the
 * caller has), and `envCacheDirs` points each variable at a per-user cache
 * directory of that name, created on demand. A pref or config key the caller
 * set, or a variable already in the environment, is never replaced.
 *
 * An `exclusive` rule owns its variables: where it does not apply they are
 * removed from the environment, the caller's included, so a feature meant for
 * one target/host pairing cannot leak into another through an inherited
 * variable. A rule's `warn` is emitted as a RuntimeWarning when it applies.
 */
export function applyLaunchRules(
	targetOs: string,
	config: Record<string, any>,
	firefoxUserPrefs: Record<string, any>,
	userPrefKeys: Set<string>,
	env: Record<string, any>,
	executablePath?: string | null,
): void {
	const launchFile = executablePath
		? buildFile(executablePath, "launch.json")
		: utilsDeps.getPath("launch.json");
	if (!fs.existsSync(launchFile)) return;
	const rules: LaunchRule[] = JSON.parse(
		fs.readFileSync(launchFile, "utf-8"),
	).rules;

	const hostOs = utilsDeps.hostOsKey();
	const applies = (rule: LaunchRule): boolean =>
		!(rule.target && !rule.target.includes(targetOs)) &&
		!(rule.host && !(hostOs && rule.host.includes(hostOs)));
	const owned = (rule: LaunchRule): string[] => [
		...Object.keys(rule.env ?? {}),
		...Object.keys(rule.envPaths ?? {}),
		...Object.keys(rule.envPathsOptional ?? {}),
		...Object.keys(rule.envFromConfig ?? {}),
		...Object.keys(rule.envCacheDirs ?? {}),
	];

	const matched = rules.filter(applies);
	const claimed = new Set(matched.flatMap(owned));
	for (const rule of rules) {
		if (!rule.exclusive || applies(rule)) continue;
		for (const key of owned(rule)) {
			if (!claimed.has(key)) delete env[key];
		}
	}

	for (const rule of matched) {
		if (rule.warn) warn(String(rule.warn), "RuntimeWarning");
		for (const [key, value] of Object.entries(rule.prefs ?? {})) {
			if (!userPrefKeys.has(key)) firefoxUserPrefs[key] = value;
		}
		for (const [key, value] of Object.entries(rule.env ?? {})) {
			if (!(key in env)) env[key] = value;
		}
		for (const [key, relative] of Object.entries(rule.envPaths ?? {})) {
			if (key in env) continue;
			const resolved = path.join(path.dirname(launchFile), relative);
			if (!fs.existsSync(resolved)) {
				throw new Error(
					`${launchFile} needs ${resolved} for ${key}, and it does not exist.`,
				);
			}
			env[key] = resolved;
		}
		for (const [key, relative] of Object.entries(rule.envPathsOptional ?? {})) {
			const resolved = path.join(path.dirname(launchFile), relative);
			if (!(key in env) && fs.existsSync(resolved)) env[key] = resolved;
		}
		for (const [key, value] of Object.entries(rule.config ?? {})) {
			if (!(key in config)) config[key] = value;
		}
		// `env` is the caller's environment (a copy of process.env by default)
		// and is spread last into the launch environment, so appending here is
		// what keeps an LD_PRELOAD someone already has.
		for (const relative of rule.ldPreload ?? []) {
			const resolved = path.join(path.dirname(launchFile), relative);
			const preload = env.LD_PRELOAD ? String(env.LD_PRELOAD) : "";
			if (fs.existsSync(resolved) && !preload.split(":").includes(resolved)) {
				env.LD_PRELOAD = preload ? `${preload}:${resolved}` : resolved;
			}
		}
		for (const [key, name] of Object.entries(rule.envCacheDirs ?? {})) {
			if (key in env) continue;
			const cacheDir = userCacheDir(`camoufox-${name}`);
			fs.mkdirSync(cacheDir, { recursive: true });
			env[key] = cacheDir;
		}
		for (const [key, configKey] of Object.entries(rule.envFromConfig ?? {})) {
			if (configKey in config && !(key in env)) {
				env[key] = pyStr(config[configKey]);
			}
		}
	}
}

/**
 * Validates the type of the value. (Python's bool is an int, so a boolean
 * passes the numeric checks there, and here.)
 */
export function validateType(value: any, expectedType: string): boolean {
	if (value instanceof PyFloat) {
		// A Python float: int/uint only when it is integral (float.is_integer()).
		const v = value.value;
		if (expectedType === "double") return true;
		if (expectedType === "int") return Number.isInteger(v);
		if (expectedType === "uint") return Number.isInteger(v) && v >= 0;
		return false;
	}
	const isInt =
		typeof value === "boolean" ||
		typeof value === "bigint" ||
		(typeof value === "number" && Number.isInteger(value));
	switch (expectedType) {
		case "str":
			return typeof value === "string";
		case "int":
			return isInt;
		case "uint":
			return isInt && Number(value) >= 0;
		case "double":
			return typeof value === "number" || isInt;
		case "bool":
			return typeof value === "boolean";
		case "array":
			return Array.isArray(value);
		case "dict":
			return (
				typeof value === "object" && value !== null && !Array.isArray(value)
			);
		default:
			return false;
	}
}

// The five fields MaskConfig::MVoices() requires of every `voices` entry. It
// skips anything missing one of them, so a bare "Name:lang:type" string or a
// half-filled object registers nothing -- and a voice list that registers
// nothing leaves the host's native voices exposed (#731).
const VOICE_FIELDS = [
	"lang",
	"name",
	"voiceUri",
	"isDefault",
	"isLocalService",
] as const;

/**
 * Validates that every `voices` entry is a complete voice object.
 */
export function validateVoices(voices: any): void {
	if (!Array.isArray(voices)) {
		throw new InvalidPropertyType(
			`Invalid type for property voices. Expected array, got ${pyTypeName(voices)}`,
		);
	}
	voices.forEach((voice, index) => {
		if (typeof voice !== "object" || voice === null || Array.isArray(voice)) {
			throw new InvalidPropertyType(
				`Invalid voices[${index}]: expected an object with ` +
					`{${VOICE_FIELDS.join(", ")}}, got ${pyTypeName(voice)} ` +
					`(${pyRepr(voice)}). Camoufox needs full voice objects, not names.`,
			);
		}
		const missing = VOICE_FIELDS.filter((field) => !(field in voice));
		if (missing.length) {
			throw new InvalidPropertyType(
				`Invalid voices[${index}]: missing ${missing.join(", ")}. ` +
					`Every voice needs {${VOICE_FIELDS.join(", ")}}.`,
			);
		}
	});
}

/**
 * Validates a `voices:speechd` grid: {"languages": [[name, lang], ...],
 * "variants": [name, ...]}, the shape MaskConfig::MSpeechdVoices() expands.
 */
export function validateSpeechdVoices(grid: any): void {
	const { languages, variants } = grid ?? {};
	const ok =
		Array.isArray(languages) &&
		languages.every(
			(e: unknown) =>
				Array.isArray(e) &&
				e.length === 2 &&
				e.every((x) => typeof x === "string"),
		) &&
		Array.isArray(variants) &&
		variants.every((v: unknown) => typeof v === "string");
	if (!ok) {
		throw new InvalidPropertyType(
			'Invalid voices:speechd: expected {"languages": [[name, lang], ...], "variants": [name, ...]}',
		);
	}
}

/**
 * Gets the OS from the config if the user agent is set, otherwise returns the
 * OS of the current system.
 */
export function getTargetOs(config: Record<string, any>): TargetOS {
	if (config["navigator.userAgent"]) {
		return determineUaOs(config["navigator.userAgent"]);
	}
	return utilsDeps.osName();
}

/**
 * Determines the OS from the user agent string.
 */
export function determineUaOs(userAgent: string): TargetOS {
	// Python's ua_parser answers "Other" rather than nothing for an
	// unrecognised UA, so its `raise` never fires and "lin" is what runs.
	const parsed = new UAParser(userAgent).getOS().name || "Other";
	// ua-parser-js reports "macOS"; the Python ua_parser reports "Mac OS X".
	if (parsed.startsWith("Mac") || parsed.startsWith("macOS")) return "mac";
	if (parsed.startsWith("Windows")) return "win";
	return "lin";
}

/**
 * Determines a sane viewport size for Camoufox if being ran in headful mode.
 *
 * Bounds are CSS pixels, the unit Firefox lays its windows out in -- see
 * display.ts for why that differs from the monitor's physical size.
 */
export function getScreenCons(headless?: boolean): Screen | null {
	if (headless === true) {
		return null; // Skip if headless
	}
	const display = utilsDeps.largestDisplay();
	if (display === null) {
		return null; // Skip if the display can't be probed
	}
	return new Screen({ maxWidth: display.width, maxHeight: display.height });
}

/**
 * Updates the fonts for the target OS.
 */
function updateFonts(config: Record<string, any>, targetOs: string): void {
	const fonts = [...loadOsFonts()[targetOs]];

	// Merge with existing fonts (np.unique sorts)
	if ("fonts" in config) {
		config.fonts = [...new Set([...fonts, ...config.fonts])].sort(comparePyStr);
	} else {
		config.fonts = fonts;
	}
}

/**
 * Asserts that the passed fingerprint is a valid Firefox fingerprint, and
 * warns that passing one is not recommended.
 */
function checkCustomFingerprint(fingerprint: Record<string, any>): void {
	const userAgent = fingerprint?.navigator?.userAgent || "";
	const browserName = parseUaFamily(userAgent);
	if (browserName !== "Firefox") {
		throw new NonFirefoxFingerprint(
			`"${browserName}" fingerprints are not supported in Camoufox. ` +
				"Using fingerprints from a browser other than Firefox WILL lead to detection. " +
				"If this is intentional, pass `i_know_what_im_doing=True`.",
		);
	}

	LeakWarning.warn("custom_fingerprint", false);
}

/** ua_parser.user_agent_parser.ParseUserAgent(ua)['family']. */
function parseUaFamily(userAgent: string): string {
	const name = new UAParser(userAgent).getBrowser().name;
	if (!name) return "Other";
	// ua-parser-js and uap-core name a few browsers differently.
	const map: Record<string, string> = {
		"Mobile Firefox": "Firefox Mobile",
		"Mobile Chrome": "Chrome Mobile",
		"Mobile Safari": "Mobile Safari",
	};
	return map[name] ?? name;
}

/**
 * general.cpu_identity for the identity's CPU: 0 compute as the host, 1 Intel
 * x86, 2 AMD x86, 3 ARM64 (every ARM64 CPU computes alike).
 */
export function cpuIdentityPref(config: Record<string, any>): number {
	const arch = config["cpu:arch"] ?? null;
	const maker = config["cpu:manufacturer"] ?? null;
	const table: Record<string, number> = LAUNCHER_CONSTANTS.cpuIdentityPref;
	if (arch === "arm") return table.arm;
	if (arch !== "x86" && arch !== null) return 0;
	const key = `x86/${pyStr(maker)}`;
	return Object.hasOwn(table, key) ? table[key] : 0;
}

/**
 * media.libvpx.realtime_only: Firefox builds libvpx realtime-only for Windows
 * and Linux on ARM64 (not macOS), which changes the WebCodecs VP8/VP9 encoders'
 * output and rejects quality-mode VP8 outright.
 */
export function vpxRealtimeOnly(
	config: Record<string, any>,
	targetOs: string,
): boolean {
	return (
		config["cpu:arch"] === "arm" && (targetOs === "win" || targetOs === "lin")
	);
}

const CPU_OS_NAMES: Record<string, string> = {
	windows: "win",
	macos: "mac",
	linux: "lin",
};

/**
 * The OSes a machine with this CPU can run, among those asked for, as
 * utils._os_for_cpu. Throws ValueError when the CPU is malformed or none of
 * them can. With no OS asked for, only OSes with a GPU fpgen recorded beside
 * such a CPU are drawn: an ARM identity is a Mac, or Linux rendering with
 * llvmpipe, until Windows-on-ARM or Linux-on-ARM GPUs are recorded.
 */
export async function osForCpu(
	cpu: unknown,
	osValue: ListOrString | null | undefined,
): Promise<ListOrString> {
	const asked =
		typeof osValue === "string"
			? [osValue]
			: osValue?.length
				? [...osValue]
				: Object.keys(CPU_OS_NAMES);
	checkValidOs(asked);
	const errors: string[] = [];
	const fits: string[] = [];
	for (const name of asked) {
		let resolved: Record<string, string>;
		try {
			resolved = coherence.resolveCpu(cpu, CPU_OS_NAMES[name]);
		} catch (e) {
			if (!(e instanceof ValueError)) throw e;
			errors.push(e.message);
			continue;
		}
		if (osValue === null || osValue === undefined) {
			const gpus = await utilsDeps.firefoxGpus(CPU_OS_NAMES[name]);
			if (
				!gpus.some(([, r]) =>
					coherence.gpuFitsCpu(
						r,
						CPU_OS_NAMES[name],
						resolved["cpu:arch"],
						resolved["cpu:manufacturer"],
					),
				)
			) {
				errors.push(`fpgen has recorded no ${name} GPU beside that CPU`);
				continue;
			}
		}
		fits.push(name);
	}
	if (!fits.length) {
		throw new ValueError(
			`cpu=${pyRepr(cpu)}: ${[...new Set(errors)].join("; ")}`,
		);
	}
	return fits.length === 1 ? fits[0] : fits;
}

/**
 * Checks if the target OS is valid.
 */
export function checkValidOs(osValue: ListOrString): void {
	if (typeof osValue !== "string") {
		for (const osName of osValue) checkValidOs(osName);
		return;
	}
	// Assert that the OS is lowercase (str.islower(): has a cased char, none upper)
	if (
		!(osValue !== osValue.toUpperCase() && osValue === osValue.toLowerCase())
	) {
		throw new InvalidOS(`OS values must be lowercase: '${osValue}'`);
	}
	// Assert that the OS is supported by Camoufox
	if (!["windows", "macos", "linux"].includes(osValue)) {
		throw new InvalidOS(`Camoufox does not support the OS: '${osValue}'`);
	}
}

/**
 * Merges new keys/values from the source into the target, given that the key
 * does not exist in the target.
 */
export function mergeInto(
	target: Record<string, any>,
	source: Record<string, any>,
): void {
	for (const [key, value] of Object.entries(source)) {
		if (!(key in target)) target[key] = value;
	}
}

/**
 * Sets a new key/value into the target, given that the key does not exist.
 */
export function setInto(
	target: Record<string, any>,
	key: string,
	value: any,
): void {
	if (!(key in target)) target[key] = value;
}

/**
 * Checks if a domain is set in the config.
 */
export function isDomainSet(
	config: Record<string, any>,
	...properties: string[]
): boolean {
	for (const prop of properties) {
		// If the . prefix exists, check if the domain is a prefix of any key
		if (prop.endsWith(".") || prop.endsWith(":")) {
			if (Object.keys(config).some((key) => key.startsWith(prop))) return true;
		} else if (prop in config) {
			// Otherwise, check if the domain is a direct key in the config
			return true;
		}
	}
	return false;
}

/** The host of a SOCKS5 proxy, or null when `proxy` is not one. */
/** Whether a Playwright proxy server is an HTTP(S) proxy (a bare host:port is one), which carries no UDP. */
export function proxyCarriesNoUdp(server: string): boolean {
	const scheme = server.includes("://")
		? server.split("://", 1)[0].toLowerCase()
		: "http";
	return scheme === "http" || scheme === "https";
}

export function socks5Host(
	proxy: ProxyConfig | undefined | null,
): string | null {
	if (!proxy) {
		return null;
	}
	let url: URL;
	try {
		url = new URL(String(proxy.server ?? ""));
	} catch {
		return null;
	}
	// URL keeps the brackets of an IPv6 host; Python's urlsplit drops them.
	return url.protocol === "socks5:"
		? url.hostname.replace(/^\[|\]$/g, "")
		: null;
}

/**
 * Who resolves the names a proxied browser visits (docs/proxy-dns.md).
 *
 * "doh", the default behind a SOCKS5 proxy: the browser, by DoH through the
 * proxy, as a Firefox at the exit resolves its own. It gets HTTPS records, so
 * it sends ECH and starts HTTP/3 where that Firefox does, and the proxy is
 * given addresses. "exit": the proxy is given names. An HTTP proxy is always
 * given names.
 */
export async function applyProxyDns(
	proxyDns: string | undefined | null,
	proxy: ProxyConfig | undefined | null,
	config: Record<string, any>,
	firefoxUserPrefs: Record<string, any>,
	exitLookedUp: boolean,
): Promise<void> {
	if (proxyDns != null && proxyDns !== "doh" && proxyDns !== "exit") {
		throw new ValueError(
			`proxy_dns must be 'doh' or 'exit', not ${JSON.stringify(proxyDns)}.`,
		);
	}
	const host = socks5Host(proxy);
	if (host === null) {
		if (proxyDns === "doh") {
			throw new ValueError("proxy_dns='doh' needs a socks5:// proxy.");
		}
		return;
	}
	if (proxyDns === "exit") {
		return;
	}
	mergeInto(firefoxUserPrefs, PROXY_DOH_PREFS);
	// The proxy's own name cannot be asked through the proxy.
	if (!(validIPv4(host) || validIPv6(host))) {
		setInto(firefoxUserPrefs, "network.trr.excluded-domains", host);
	}
	// The browser picks the address now, so it has to know whether the exit
	// can reach an IPv6 one. Asked only of an exit the launch looks up (geoip).
	if (
		exitLookedUp &&
		!("network:ipv4Only" in config) &&
		!("webrtc:ipv6" in config) &&
		(await utilsDeps.publicIpv6(ProxyHelper.asString(proxy as ProxyConfig))) ===
			null
	) {
		config["network:ipv4Only"] = true;
	}
}

/**
 * Send a connection's TLS ClientHello behind its SOCKS5 CONNECT request,
 * before the proxy's reply. Only for a proxy that forwards what it has
 * received once it has connected (docs/proxy-dns.md).
 */
export function applyProxyOptimisticData(
	enabled: boolean | undefined | null,
	proxy: ProxyConfig | undefined | null,
	firefoxUserPrefs: Record<string, any>,
): void {
	if (!enabled) {
		return;
	}
	if (proxy != null && socks5Host(proxy) === null) {
		throw new ValueError("proxy_optimistic_data needs a socks5:// proxy.");
	}
	firefoxUserPrefs["network.proxy.socks5_optimistic_data"] = true;
}

/**
 * Whether this host has a public IPv6 address that geolocates where the IPv4
 * identity does. Warns when it has one that does not.
 */
async function keepsIPv6(
	geoConfig: Record<string, any>,
	geoipDb: string | undefined,
	iKnowWhatImDoing: boolean,
): Promise<boolean> {
	const ipv6 = await utilsDeps.publicIpv6();
	if (ipv6 === null) {
		return false;
	}
	let ipv6Config: Record<string, any> = {};
	try {
		ipv6Config = (await utilsDeps.getGeolocation(ipv6, geoipDb)).asConfig();
	} catch (error) {
		if (!(error instanceof UnknownIPLocation)) {
			throw error;
		}
	}
	if (
		["timezone", "locale:region"].every(
			(key) => ipv6Config[key] === geoConfig[key],
		)
	) {
		return true;
	}
	LeakWarning.warn("ipv6_elsewhere", iKnowWhatImDoing);
	return false;
}

/**
 * Warns for each coherence violation the launch left in place because the
 * caller set the values involved. Camoufox does not overwrite what the caller
 * passed, but an identity no real machine presents is detectable, and a caller
 * that records its identities needs to know that it holds one (#956).
 */
function warnKeptIncoherent(violations: coherence.Violation[]): void {
	for (const violation of violations) {
		if (!violation.kept?.length) continue;
		const keys = violation.kept.join(", ");
		warn(
			loadWarnings()
				.caller_value_incoherent.replaceAll("{keys}", keys)
				.replace("{detail}", () => violation.detail),
			"LeakWarning",
		);
	}
}

/**
 * Warns the user if they are manually setting properties that Camoufox already
 * sets internally.
 */
function warnManualConfig(config: Record<string, any>): void {
	// Manual locale setting
	if (
		isDomainSet(
			config,
			"navigator.language",
			"headers.Accept-Language",
			"locale:",
		)
	) {
		LeakWarning.warn("locale", false);
	}
	// Manual geolocation and timezone setting
	if (isDomainSet(config, "geolocation:", "timezone")) {
		LeakWarning.warn("geolocation", false);
	}
	// Manual User-Agent setting
	if (isDomainSet(config, "headers.User-Agent")) {
		LeakWarning.warn("header-ua", false);
	}
	// Manual navigator setting
	if (isDomainSet(config, "navigator.")) {
		LeakWarning.warn("navigator", false);
	}
	// Touchscreen digitizer spoofing. Called out separately from the blanket
	// navigator warning because the knock-on effects reach past navigator into
	// CSS pointer media queries and the TouchEvent interfaces.
	if (isDomainSet(config, "navigator.maxTouchPoints")) {
		LeakWarning.warn("max_touch_points", false);
	}
	if (pyTruthy(config.instantAnimations)) {
		LeakWarning.warn("instant_animations", false);
	}
	// Manual screen/window setting
	if (isDomainSet(config, "screen.", "window.", "document.body.")) {
		LeakWarning.warn("viewport", false);
	}
}

const WINDOW_DIM_KEYS = [
	"window.outerWidth",
	"window.outerHeight",
	"window.innerWidth",
	"window.innerHeight",
];

/** The CAMOU_CONFIG chunks of a set of launch options, reassembled in order. */
export function camouConfigBlob(fromOptions: Record<string, any>): string {
	const env: Record<string, any> = fromOptions.env ?? {};
	return Object.entries(env)
		.filter(([k]) => k.startsWith("CAMOU_CONFIG_"))
		.map(
			([k, v]) =>
				[
					Number.parseInt(k.slice(k.lastIndexOf("_") + 1), 10),
					String(v),
				] as const,
		)
		.sort((a, b) => a[0] - b[0])
		.map(([, v]) => v)
		.join("");
}

/** The OS of the identity these launch options claim, the host's when they
 * claim no user agent. */
export function launchOs(fromOptions: Record<string, any>): OsName {
	const blob = camouConfigBlob(fromOptions);
	return OS_NAMES[getTargetOs(blob ? JSON.parse(blob) : {})];
}

/**
 * The core count the browser must be pinned to for these launch options, or
 * null: the identity's navigator.hardwareConcurrency when this host can honour
 * it (see cpu_affinity), so a page measuring parallelism sees the reported
 * number.
 */
export function pinnedCoreCount(
	fromOptions: Record<string, any>,
): number | null {
	const blob = camouConfigBlob(fromOptions);
	if (!blob || !cpuAffinity.supported()) return null;
	let value: unknown;
	try {
		const parsed = JSON.parse(blob);
		value =
			parsed && typeof parsed === "object" && !Array.isArray(parsed)
				? parsed["navigator.hardwareConcurrency"]
				: undefined;
	} catch {
		return null;
	}
	// The host's count, not this process's live mask: a concurrent pinned
	// launch narrows that while its browser spawns.
	const cores = cpuAffinity.hostCoreCount();
	if (
		typeof value === "number" &&
		Number.isInteger(value) &&
		value >= 1 &&
		value < cores
	) {
		return value;
	}
	return null;
}

/**
 * PID of the process that will spawn the browser (its children inherit the
 * CPU affinity set on it). Python's driver is a separate Node process;
 * playwright-core runs in this one.
 */
export function driverPid(): number {
	return process.pid;
}

/**
 * Whether the CAMOU_CONFIG in a set of launch options spoofs any window
 * dimension. The config is chunked across CAMOU_CONFIG_<n> env vars, so
 * reassemble it in index order before looking.
 */
export function spoofsWindowDimensions(
	fromOptions: Record<string, any>,
): boolean {
	const blob = camouConfigBlob(fromOptions);
	if (!blob) return false;
	return WINDOW_DIM_KEYS.some((key) => blob.includes(key));
}

/**
 * Playwright emulates four media features on every context it creates, whether
 * or not the caller asked: `colorScheme` defaults to "light" and reducedMotion /
 * forcedColors / contrast to their no-preference values. That is an override,
 * not a passthrough -- the page then reports it whatever the host is set to. The
 * JS API's `null` (Python's "no-override") is Playwright's own opt-out: it sends
 * no emulation at all and the browser answers from the host.
 */
export const STOCK_MEDIA_DEFAULTS = {
	colorScheme: null,
	reducedMotion: null,
	forcedColors: null,
	contrast: null,
} as const;

/** Fill STOCK_MEDIA_DEFAULTS into any media option the caller left unset. */
function withStockMediaDefaults(
	opts: Record<string, any>,
): Record<string, any> {
	const out = { ...opts };
	for (const [option, value] of Object.entries(STOCK_MEDIA_DEFAULTS)) {
		if (out[option] === undefined) out[option] = value;
	}
	return out;
}

/**
 * Default newPage()/newContext() to the host's own media features.
 *
 * Explicit colorScheme / reducedMotion / forcedColors / contrast from the caller
 * always wins; this only replaces Playwright's silent defaults.
 */
export function attachStockMediaDefaults<T>(target: T): T {
	for (const name of ["newPage", "newContext"] as const) {
		const original = (target as any)[name];
		if (typeof original !== "function") continue;
		(target as any)[name] = (options?: Record<string, any>, ...rest: any[]) =>
			original.call(target, withStockMediaDefaults(options ?? {}), ...rest);
	}
	return target;
}

const CAMOUFOX_SOCKS5_AUTH = Symbol.for("camoufox.socks5Auth");

/**
 * Let newContext()/newPage() of `target` take a SOCKS5 proxy with a username
 * and password (python/src/camoufox/utils.py attach_socks5_auth).
 *
 * Playwright refuses one ("Browser does not support socks5 proxy
 * authentication"). The context is made with the proxy alone, and an init
 * script hands Juggler the credentials before newContext() resolves
 * (socks5Auth, proxyAuthInitScript). Playwright's newPage() makes its context
 * through newContext(), so it is covered too.
 */
export function attachSocks5Auth<T>(target: T): T {
	const owner = target as any;
	const original = owner?.newContext;
	if (typeof original !== "function" || original[CAMOUFOX_SOCKS5_AUTH])
		return target;
	const newContext = async (options?: Record<string, any>, ...rest: any[]) => {
		const [proxy, auth] = socks5Auth(options?.proxy);
		const context = await original.call(
			target,
			options && auth ? { ...options, proxy } : options,
			...rest,
		);
		if (auth) await context.addInitScript(proxyAuthInitScript(auth));
		return context;
	};
	(newContext as any)[CAMOUFOX_SOCKS5_AUTH] = true;
	owner.newContext = newContext;
	return target;
}

// Where a browser or context keeps the geometry its pages claim
// (launchGeometry), where NewContext() leaves its identity's for the
// newContext() it is about to make, and the mark of a fitted browser
// (python/src/camoufox/utils.py _GEOMETRY, _NEXT_CONTEXT).
const CAMOUFOX_GEOMETRY = Symbol.for("camoufox.geometry");
const CAMOUFOX_NEXT_CONTEXT = Symbol.for("camoufox.nextContext");
const CAMOUFOX_VIEWPORT_FIT = Symbol.for("camoufox.viewportFit");

/** The viewport Playwright gives a context that asks for neither a viewport nor none. */
export const PLAYWRIGHT_DEFAULT_VIEWPORT = { width: 1280, height: 720 };

/** What an identity claims around its pages (launchGeometry). */
export interface Geometry {
	os: TargetOS;
	screen: [number, number];
	window: Box | null;
}

/**
 * What a launch's identity claims around its pages, from the CAMOU_CONFIG in
 * the launch options; null when the identity claims no screen
 * (python/src/camoufox/utils.py launch_geometry).
 *
 * The window is where CamoufoxWindow.sys.mjs puts the browser's real window,
 * which every page reports in outerWidth/outerHeight: the identity's outer
 * size, or, where the identity sets the content area instead, that with the
 * recorded chrome around it.
 */
export function launchGeometry(
	fromOptions: Record<string, any>,
): Geometry | null {
	const blob = camouConfigBlob(fromOptions);
	let config: any;
	try {
		config = blob ? JSON.parse(blob) : {};
	} catch {
		return null;
	}
	if (!isPlainObject(config)) return null;
	const width = config["screen.width"];
	const height = config["screen.height"];
	if (!(width && height)) return null;
	const osKey = getTargetOs(config);
	const size = (["Width", "Height"] as const).map((axis, i) => {
		const inner = config[`window.inner${axis}`];
		return inner
			? inner + VIEWPORT_WINDOW_CHROME[osKey][i]
			: config[`window.outer${axis}`];
	});
	const window: Box | null = size.every(Boolean)
		? {
				x: config["window.screenX"] || 0,
				y: config["window.screenY"] || 0,
				width: size[0],
				height: size[1],
			}
		: null;
	return { os: osKey, screen: [width, height], window };
}

function boxSize(value: any): [number, number] | null {
	if (isPlainObject(value) && value.width && value.height)
		return [Math.trunc(value.width), Math.trunc(value.height)];
	return null;
}

function fmtSize(size: readonly number[]): string {
	return `${size[0]}x${size[1]}`;
}

function warnViewportScreen(
	geometry: Geometry,
	viewport: readonly number[],
	claimed: readonly number[],
	reason: string,
): void {
	LeakWarning.warn("viewport_screen", undefined, {
		viewport: fmtSize(viewport),
		screen: fmtSize(claimed),
		os: OS_NAMES[geometry.os],
		chrome: fmtSize(VIEWPORT_WINDOW_CHROME[geometry.os]),
		taskbar: BASELINE_TASKBAR_HEIGHT[geometry.os],
		reason,
	});
}

function warnViewportWindow(
	viewport: readonly number[],
	window: Box | null,
): void {
	if (window && (viewport[0] > window.width || viewport[1] > window.height))
		LeakWarning.warn("viewport_window", undefined, {
			viewport: fmtSize(viewport),
			window: fmtSize([window.width, window.height]),
		});
}

/**
 * The screen a new context must claim so that its pages fit on it, or null
 * when the identity's own already holds them
 * (python/src/camoufox/utils.py fit_context_screen).
 *
 * A viewport sits in a window the recorded chrome larger (screenFloor), and
 * the pages report the browser's window as theirs, so the screen holds both;
 * one that does not is replaced with a recorded screen that does
 * (drawScreen). Playwright's own `screen` option, which Juggler does not
 * apply, is the screen the caller chose: it is claimed as given. The caller's
 * viewport is never changed, so where no screen or no window can hold it,
 * this warns.
 */
export function fitContextScreen(
	geometry: Geometry,
	options: Record<string, any>,
): [number, number] | null {
	const { os: osKey, screen, window } = geometry;
	// `viewport: null` is the JS API's no viewport; left out, Playwright's default.
	const viewport =
		options.viewport === null
			? null
			: (boxSize(options.viewport) ?? boxSize(PLAYWRIGHT_DEFAULT_VIEWPORT));
	const floor = screenFloor(
		osKey,
		viewport && { width: viewport[0], height: viewport[1] },
		window,
	);
	const holds = (size: readonly number[]) =>
		size[0] >= floor[0] && size[1] >= floor[1];
	const shown = viewport ?? (window ? [window.width, window.height] : [0, 0]);

	let claimed: [number, number] | null = null;
	const requested = boxSize(options.screen);
	if (requested) {
		claimed =
			requested[0] !== screen[0] || requested[1] !== screen[1]
				? requested
				: null;
		if (!holds(requested))
			warnViewportScreen(
				geometry,
				shown,
				requested,
				"this one is the screen= the context was given, so it is kept",
			);
	} else if (!holds(screen)) {
		claimed = drawScreen(osKey, floor);
		if (claimed === null)
			warnViewportScreen(
				geometry,
				shown,
				screen,
				`no recorded ${OS_NAMES[osKey]} screen is ${fmtSize(floor)} or larger`,
			);
	}
	if (viewport) warnViewportWindow(viewport, window);
	return claimed;
}

/**
 * The init script that makes a context claim a `width` x `height` screen
 * (screen-spoofing.patch; the available rect follows it).
 */
export function screenInitScript(width: number, height: number): string {
	return `if (typeof window.setScreenDimensions === "function") window.setScreenDimensions(${Math.trunc(width)}, ${Math.trunc(height)});`;
}

/**
 * Make every newContext()/newPage() of `target` claim a screen its pages fit
 * on (python/src/camoufox/utils.py attach_viewport_fit).
 *
 * `geometry` is what the launch's identity claims (launchGeometry). A context
 * claims that, or the identity NewContext() hands over, with the screen
 * fitContextScreen() decides set through the per-context screen setter. The
 * context keeps what it claims, for setViewportSize().
 */
export function attachViewportFit<T>(target: T, geometry?: Geometry | null): T {
	const owner = target as any;
	if (geometry) owner[CAMOUFOX_GEOMETRY] = geometry;
	const original = owner?.newContext;
	// Marked on the browser, not the method: one check per context, however
	// many other wrappers sit around it.
	if (typeof original !== "function" || owner[CAMOUFOX_VIEWPORT_FIT])
		return target;
	owner[CAMOUFOX_VIEWPORT_FIT] = true;
	owner.newContext = async (options?: Record<string, any>, ...rest: any[]) => {
		// Read before the first await: NewContext() set it just before this call.
		const claimed: Geometry | null =
			owner[CAMOUFOX_NEXT_CONTEXT] ?? owner[CAMOUFOX_GEOMETRY] ?? null;
		delete owner[CAMOUFOX_NEXT_CONTEXT];
		const screen = claimed ? fitContextScreen(claimed, options ?? {}) : null;
		const context = await original.call(target, options, ...rest);
		if (screen) await context.addInitScript(screenInitScript(...screen));
		if (claimed)
			context[CAMOUFOX_GEOMETRY] = {
				...claimed,
				screen: screen ?? claimed.screen,
			};
		return context;
	};
	return target;
}

/**
 * Warn when page.setViewportSize() asks for a page its context's screen or
 * window cannot hold. The screen setter is sealed once a page has loaded, so
 * a context keeps the screen it started with.
 */
export function checkViewportSize(
	geometry: Geometry | null | undefined,
	size: any,
	reason = "set_viewport_size() comes after the context's pages have loaded, so the screen stays",
): void {
	const viewport = boxSize(size);
	if (!(geometry && viewport)) return;
	const floor = screenFloor(geometry.os, {
		width: viewport[0],
		height: viewport[1],
	});
	if (geometry.screen[0] < floor[0] || geometry.screen[1] < floor[1])
		warnViewportScreen(geometry, viewport, geometry.screen, reason);
	warnViewportWindow(viewport, geometry.window);
}

/**
 * A persistent context's pages claim the launch's identity: keep it for
 * setViewportSize(), and warn when the launch's own viewport does not fit it.
 * launchOptions() draws the identity around a viewport it is given, so this
 * only catches one the options were built without.
 */
export function attachPersistentGeometry<T>(
	context: T,
	fromOptions: Record<string, any>,
): T {
	const geometry = launchGeometry(fromOptions);
	if (geometry) {
		(context as any)[CAMOUFOX_GEOMETRY] = geometry;
		checkViewportSize(
			geometry,
			fromOptions.viewport,
			"this persistent launch was given an identity drawn without the viewport",
		);
	}
	return context;
}

/** The OS keys an `os` launch option may draw: all of them when it names none. */
function osKeys(os: string | readonly string[] | null | undefined): TargetOS[] {
	const names = typeof os === "string" ? [os] : [...(os ?? [])];
	const keys = names
		.filter((name) => name in OS_CODE)
		.map((name) => OS_CODE[name] as TargetOS);
	return keys.length ? keys : (Object.keys(OS_NAMES) as TargetOS[]);
}

/**
 * The bound on a launch identity's screen that holds a `viewport` page in its
 * window (the caller's `window`, or one the recorded chrome larger), for
 * whichever OS the draw picks, within the caller's or the display's `screen`
 * bound (python/src/camoufox/utils.py viewport_screen_bound).
 */
export function viewportScreenBound(
	viewport: [number, number],
	os: string | readonly string[] | null | undefined,
	screen: Screen | null,
	window: readonly [number, number] | null | undefined,
): Screen {
	const floors = osKeys(os).map((key) => {
		const [chromeW, chromeH] = VIEWPORT_WINDOW_CHROME[key];
		const outer = window ?? [viewport[0] + chromeW, viewport[1] + chromeH];
		return screenFloor(
			key,
			{ width: viewport[0], height: viewport[1] },
			{ width: outer[0], height: outer[1] },
		);
	});
	return new Screen({
		minWidth: Math.max(...floors.map((f) => f[0]), screen?.minWidth ?? 0),
		maxWidth: screen?.maxWidth ?? null,
		minHeight: Math.max(...floors.map((f) => f[1]), screen?.minHeight ?? 0),
		maxHeight: screen?.maxHeight ?? null,
	});
}

/**
 * A bound on the screen a NewContext() identity draws, so that it holds the
 * context's pages: the viewport the caller asks for, with the recorded chrome
 * around it, and the browser's window, which the pages report as theirs
 * (screenFloor). Without a known OS, the bound holds them for any.
 */
export function contextScreenBound(
	browser: any,
	os: string | null | undefined,
	contextOptions: Record<string, any>,
): Screen | null {
	const geometry: Geometry | undefined = browser?.[CAMOUFOX_GEOMETRY];
	const window = geometry?.window ?? null;
	const viewport = boxSize(contextOptions.viewport);
	if (!(viewport || window)) return null;
	const osKeys: TargetOS[] =
		os && os in OS_CODE
			? [OS_CODE[os] as TargetOS]
			: os && os in OS_NAMES
				? [os as TargetOS]
				: (Object.keys(OS_NAMES) as TargetOS[]);
	const floors = osKeys.map((key) =>
		screenFloor(
			key,
			viewport && { width: viewport[0], height: viewport[1] },
			window,
		),
	);
	return new Screen({
		minWidth: Math.max(...floors.map((f) => f[0])),
		minHeight: Math.max(...floors.map((f) => f[1])),
	});
}

/**
 * Tell attachViewportFit() what the next context of `browser` claims: the
 * NewContext() identity in `fingerprint`, in the browser's window.
 */
export function handOverContextGeometry(
	browser: any,
	fingerprint: { config: Record<string, any>; preset: Record<string, any> },
): void {
	const config = fingerprint.config;
	const screen = fingerprint.preset?.screen ?? {};
	const width = screen.width || config["screen.width"];
	const height = screen.height || config["screen.height"];
	if (!(width && height)) {
		delete browser[CAMOUFOX_NEXT_CONTEXT];
		return;
	}
	const geometry: Geometry | undefined = browser[CAMOUFOX_GEOMETRY];
	browser[CAMOUFOX_NEXT_CONTEXT] = {
		os: OS_CODE[
			targetOsFromPlatform(String(config["navigator.platform"] ?? ""))
		] as TargetOS,
		screen: [width, height],
		window: geometry?.window ?? null,
	} satisfies Geometry;
}

/** Drop a handOverContextGeometry() that no newContext() took. */
export function takeBackContextGeometry(browser: any): void {
	delete browser[CAMOUFOX_NEXT_CONTEXT];
}

/**
 * page.setViewportSize() on a page of a Camoufox launch: checkViewportSize()
 * against what the page's context claims (attachDriverDefaults in
 * driver_defaults.ts calls it where the client sends the request).
 */
export function checkPageViewportSize(page: any, size: any): void {
	checkViewportSize(page?._browserContext?.[CAMOUFOX_GEOMETRY], size);
}

/**
 * Warn when newPage()/newContext() asks for isMobile: Camoufox only has desktop
 * identities, and Juggler ignores the option (TargetRegistry.js).
 */
export function attachDesktopOnlyWarning<T>(target: T): T {
	for (const name of ["newPage", "newContext"] as const) {
		const original = (target as any)[name];
		if (typeof original !== "function") continue;
		(target as any)[name] = (options?: Record<string, any>, ...rest: any[]) => {
			if (options?.isMobile || options?.is_mobile)
				LeakWarning.warn("is_mobile");
			return original.call(target, options, ...rest);
		};
	}
	return target;
}

/** The machine a browser's contexts must claim: its OS and, if hardware, its GPU. */
export type HostIdentity = [TargetOS | null, Gpu | null];

/**
 * Whether the canvas is covered, and the host GPU the identity claims.
 *
 * The canvas renders on the host, so the identity claims the host's GPU when it
 * can: on the host's OS, a GPU or software renderer fpgen has recorded there,
 * with no GPU named or that same one named. With WebGL off no GPU is claimed.
 * Any other identity contradicts the pixels, so the canvas is covered unless the
 * caller chose canvas_noise: false.
 */
export async function planRendering(
	targetOs: string | null,
	canvasNoise: boolean | null | undefined,
	namedGpu: Gpu | null,
	webglDisabled: boolean,
	probe: () => Promise<Gpu | null>,
): Promise<[boolean, Gpu | null]> {
	if (canvasNoise) return [true, null];
	if (targetOs && targetOs === utilsDeps.hostOsKey()) {
		const host = webglDisabled ? null : await probe();
		if (host === null && namedGpu === null) return [false, null];
		const isHost = ([vendor, renderer]: Gpu) =>
			vendor === host?.[0] && renderer === host?.[1];
		if (
			(namedGpu === null || isHost(namedGpu)) &&
			(await utilsDeps.firefoxGpus(targetOs)).some(isHost)
		) {
			return [false, host];
		}
	}
	return [canvasNoise == null, null];
}

/**
 * For a launch without the canvas placeholder, the machine its contexts must
 * claim: the host's OS, and the host GPU it claims (planRendering). Only for
 * the default `canvasNoise` (undefined); a caller who chose it, or built the
 * options, keeps their contexts as they ask. Read before the launch, so a
 * failed probe leaves no browser behind.
 */
export async function hostIdentity(
	fromOptions: Record<string, any>,
	canvasNoise: boolean | undefined,
): Promise<HostIdentity | null> {
	const prefs = fromOptions.firefoxUserPrefs ?? {};
	// A farm-rendered browser draws there, not on this host.
	const env = fromOptions.env ?? {};
	if (
		canvasNoise != null ||
		hasCanvasPlaceholder(prefs) ||
		pro.RENDER_FILE_ENV in env
	)
		return null;
	// Without the placeholder, the launch claimed the host's OS and no named GPU.
	const hostOs = utilsDeps.hostOsKey();
	const [covered, gpu] = await planRendering(
		hostOs,
		undefined,
		null,
		Boolean(prefs["webgl.disabled"]),
		() =>
			utilsDeps.hostGpu(
				fromOptions.executablePath,
				fromOptions.headless,
				fromOptions.env,
				prefs,
			),
	);
	return covered ? null : [hostOs, gpu];
}

/**
 * The OS and GPU a new context on `browser` claims (null: drawn).
 *
 * On a browser without the canvas placeholder they are the host's, since the
 * canvas renders there; asking for anything else throws.
 */
export function contextIdentity(
	browser: any,
	os: string | undefined,
	preset: Record<string, any> | undefined,
): [string | undefined, Gpu | null] {
	const hostIdentity: [TargetOS, Gpu | null] | undefined =
		browser._camoufoxHostIdentity;
	if (!hostIdentity) return [os, null];
	const [hostOs, gpu] = hostIdentity;
	const hostName = OS_NAMES[hostOs];
	const hasPreset = pyTruthy(preset);
	const presetGpu = preset?.webgl ?? {};
	if (
		(os || hostName) !== hostName ||
		(hasPreset &&
			targetOsFromPlatform(preset?.navigator?.platform ?? "") !== hostName) ||
		(gpu &&
			hasPreset &&
			(presetGpu.unmaskedVendor !== gpu[0] ||
				presetGpu.unmaskedRenderer !== gpu[1]))
	) {
		throw new ValueError(
			`This browser renders its canvas as this ${hostName} machine, so its contexts claim it` +
				`${gpu ? ` and its GPU ${JSON.stringify(gpu)}` : ""}. Launch it with canvas_noise: true ` +
				"to give a context another OS or GPU.",
		);
	}
	return [hostName, gpu];
}

/**
 * Normalise a context-options object onto the JS API's `viewport: null`,
 * defaulting to it when the caller expressed no preference. Playwright-Python
 * takes `no_viewport=True`; a caller-supplied `noViewport` is accepted and
 * translated.
 */
export function applyNoViewport(
	opts: Record<string, any>,
): Record<string, any> {
	const out = { ...opts };
	if ("noViewport" in out) {
		const noViewport = out.noViewport;
		delete out.noViewport;
		if (noViewport && !("viewport" in out)) out.viewport = null;
		return out;
	}
	if (!("viewport" in out)) out.viewport = null;
	return out;
}

/**
 * Default newPage()/newContext() to no viewport.
 *
 * Playwright applies a 1280x720 viewport by default, which makes Juggler ask
 * the content window to become 1280x720 (TargetRegistry.updateViewportSize).
 * When Camoufox is pinning the window to a spoofed size, that request can
 * never be satisfied, and awaitViewportDimensions has no timeout -- so the
 * second newPage() hangs forever (daijro/camoufox#666). An explicit viewport
 * from the caller always wins.
 */
export function attachNoViewportDefault<T>(target: T): T {
	for (const name of ["newPage", "newContext"] as const) {
		const original = (target as any)[name];
		if (typeof original !== "function") continue;
		(target as any)[name] = (options?: Record<string, any>, ...rest: any[]) =>
			original.call(target, applyNoViewport(options ?? {}), ...rest);
	}
	return target;
}

/** The headless modes NewBrowser and launchServer accept. */
export type Headless = boolean | "virtual" | "virtual-gpu";

/** The options of the display headless="virtual-gpu" starts. */
export interface GpuDisplayOptions {
	/** The GPU for headless="virtual-gpu" and, on Linux, for headless=true
	 * an index, a render or card node, a PCI address,
	 * vendor:device ids or a vendor name. Defaults to $CAMOUFOX_GPU, or the
	 * host's only GPU. headless=true also takes "software", and defaults to the
	 * boot card when there are several. */
	gpu?: string | number;
	/** Fail the launch (the default) when the browser on the GPU display does
	 * not render on the GPU; false warns instead. */
	require_gpu?: boolean;
}

/**
 * The DRM render node a headless launch draws with on Linux; the
 * browser's glxtest and GfxInfo read it. Unset: Mesa's software rasterizer.
 */
export const HEADLESS_RENDER_NODE_ENV = "CAMOU_HEADLESS_RENDER_NODE";

function isLinuxHeadless(headless: unknown): boolean {
	return headless === true && utilsDeps.hostOsKey() === "lin";
}

/**
 * Names in `env` the GPU a headless=true launch on Linux draws with, as a
 * desktop does: the card gpu= names, else CAMOUFOX_GPU's or the host's only or
 * boot GPU (headlessRenderNode). A node already named is kept.
 *
 * The desktop's display is taken out: headless Firefox would draw through it,
 * in software and not at all where it refuses the connection (an ssh shell's
 * DISPLAY), so a page would see another browser than on a server.
 */
export function headlessGpuEnv(
	headless: unknown,
	env: EnvVars,
	gpu?: string | number,
): void {
	if (!isLinuxHeadless(headless)) return;
	delete env.DISPLAY;
	delete env.WAYLAND_DISPLAY;
	if (HEADLESS_RENDER_NODE_ENV in env) return;
	const node = utilsDeps.headlessRenderNode(gpu);
	if (node) env[HEADLESS_RENDER_NODE_ENV] = node;
}

/**
 * Start the display headless="virtual" or "virtual-gpu" asks for, or pick the
 * GPU a headless=true launch on Linux draws with.
 *
 * Takes the display's own options out of `options` and points the launch at
 * the display. Returns the display, or null, and the headless value to launch
 * with.
 */
export async function startVirtualDisplay(
	headless: Headless | undefined,
	debug: boolean | undefined,
	options: LaunchOptions & GpuDisplayOptions,
): Promise<[VirtualDisplay | null, boolean | undefined]> {
	const { gpu, require_gpu } = options;
	delete options.gpu;
	delete options.require_gpu;
	const env = (options.env ?? process.env) as EnvVars;
	if (isLinuxHeadless(headless)) {
		if (require_gpu !== undefined) {
			throw new ValueError(
				"require_gpu applies to headless='virtual-gpu' only",
			);
		}
		const picked = { ...env };
		headlessGpuEnv(headless, picked, gpu);
		if (
			HEADLESS_RENDER_NODE_ENV in picked ||
			"DISPLAY" in env ||
			"WAYLAND_DISPLAY" in env
		) {
			options.env = picked;
		}
		return [null, true];
	}
	let display: VirtualDisplay;
	if (headless === "virtual-gpu") {
		display = new GpuDisplay(
			utilsDeps.selectGpu(gpu),
			debug ?? false,
			require_gpu !== false,
		);
		options.firefox_user_prefs = {
			...GPU_PREFS,
			...options.firefox_user_prefs,
		};
	} else if (gpu !== undefined || require_gpu !== undefined) {
		throw new ValueError(
			"gpu applies to headless='virtual-gpu' and headless=true on Linux; " +
				"require_gpu to headless='virtual-gpu' only",
		);
	} else if (headless === "virtual") {
		display = new VirtualDisplay(debug ?? false);
	} else {
		return [null, headless];
	}
	options.virtual_display = await display.get();
	return [display, false];
}

/**
 * Attaches the virtual display to the browser's cleanup, and on a GPU display
 * checks the browser renders on the GPU. (Python has an async and a sync
 * variant; playwright-core has one API.)
 */
export async function attachVirtualDisplay<T>(
	browser: T,
	virtualDisplay?: VirtualDisplay | null,
): Promise<T> {
	if (!virtualDisplay) return browser; // Skip if no virtual display is provided

	const target = browser as any;
	const originalClose = target.close.bind(target);

	target.close = async (...args: any[]) => {
		try {
			return await originalClose(...args);
		} finally {
			virtualDisplay.kill();
		}
	};
	// close() never runs on an unexpected disconnect/close, so wire teardown
	// directly too; kill() is idempotent.
	target.on?.(target.contexts ? "disconnected" : "close", () =>
		virtualDisplay.kill(),
	);
	target._virtualDisplay = virtualDisplay;

	if (virtualDisplay instanceof GpuDisplay) {
		try {
			await proveGpu(target, virtualDisplay);
		} catch (error) {
			await target.close();
			throw error;
		}
	}
	return browser;
}

/**
 * The Firefox version of the build about to launch: the named executable's own
 * application.ini, or the installed release. A named executable without one
 * throws, since claiming another build's version would leak in the UA.
 */
export function resolveVerstr(executablePath?: string | null): string {
	if (!executablePath) return utilsDeps.installedVerStr();
	const ini = buildFile(executablePath, "application.ini");
	for (const line of fs.readFileSync(ini, "utf-8").split(/\r\n|\r|\n/)) {
		if (line.startsWith("Version=")) {
			return line.slice("Version=".length).trim();
		}
	}
	throw new ValueError(`${ini} names no Version`);
}

/** A bound on the screen a generated fingerprint may claim. */
type ScreenConstraint =
	| Screen
	| {
			min_width?: number;
			max_width?: number;
			min_height?: number;
			max_height?: number;
			minWidth?: number;
			maxWidth?: number;
			minHeight?: number;
			maxHeight?: number;
	  };

function toScreen(screen: ScreenConstraint): Screen {
	if (screen instanceof Screen) return screen;
	const s = screen as Record<string, number | undefined>;
	return new Screen({
		minWidth: s.minWidth ?? s.min_width,
		maxWidth: s.maxWidth ?? s.max_width,
		minHeight: s.minHeight ?? s.min_height,
		maxHeight: s.maxHeight ?? s.max_height,
	});
}

export interface LaunchOptions {
	/** Camoufox properties to use.
	 * (read https://github.com/daijro/camoufox/blob/main/README.md) */
	config?: Record<string, any>;
	/** Operating system to use for the fingerprint generation. Can be
	 * "windows", "macos", "linux", or a list to randomly choose from. */
	os?: ListOrString;
	/** Whether to block all images. */
	block_images?: boolean;
	/** Whether to block WebRTC entirely. */
	block_webrtc?: boolean;
	/** Whether to block WebGL. To prevent leaks, only use this for special cases. */
	block_webgl?: boolean;
	/** Disables the Cross-Origin-Opener-Policy, allowing elements in cross-origin
	 * iframes, such as the Turnstile checkbox, to be clicked. */
	disable_coop?: boolean;
	/** Use a specific WebGL vendor/renderer pair, as [vendor, renderer]. */
	webgl_config?: [string, string];
	/** The CPU the identity computes as: { arch: "x86" or "arm", manufacturer },
	 * either key optional (a manufacturer implies its arch). Firefox never
	 * reports it, but canvas pixels, Web Audio samples, encoded Opus,
	 * relaxed-SIMD wasm and NaN signs differ between x86-64 and ARM64, and
	 * canvas and Opus between Intel and AMD; the browser computes them as the
	 * claimed CPU does. Manufacturers per OS: macos x86 intel, arm apple;
	 * windows x86 intel or amd, arm qualcomm; linux x86 intel or amd, arm
	 * apple, qualcomm, broadcom, nvidia, ampere, rockchip, mediatek, amlogic or
	 * allwinner. A pair no machine on the OS has (an AMD Mac, an Apple x86 CPU),
	 * or one the GPU contradicts (an Apple GPU on x86, an Intel iGPU on AMD),
	 * throws ValueError. Without `os`, the OS is drawn among those with a
	 * recorded GPU for the CPU. By default the CPU follows the GPU (Apple GPU:
	 * Apple ARM; Intel iGPU or Intel Mac: Intel; Radeon iGPU: AMD) and a core
	 * count only Intel ships, otherwise x86 drawn 81% Intel, as among
	 * Firefox's x86 users. */
	cpu?: { arch?: "x86" | "arm"; manufacturer?: string };
	/** Calculate longitude, latitude, timezone, country, & locale based on the IP
	 * address. Pass the target IP address to use, or `true` to find it. */
	geoip?: string | boolean;
	/** Name of the GeoIP database to use (e.g. "GeoIP AIO by daijro"). */
	geoip_db?: string;
	/** Driver-side humanization per channel, `{ mouse, keyboard, scroll, seed }` of myuri() or raw(); `true` is myuri() on every channel, and a channel the object omits is myuri(). The browser never humanizes input itself. */
	humanize?: HumanizeSetting;
	/** Locale(s) to use. The first listed locale is used for the Intl API. */
	locale?: string | string[];
	/** List of Firefox addons to use (paths to extracted addons). */
	addons?: string[];
	/** Fonts to load into Camoufox (in addition to the target `os`'s). */
	fonts?: string[];
	/** If enabled, OS-specific system fonts will not be passed to Camoufox. */
	custom_fonts_only?: boolean;
	/** Default addons to exclude. */
	exclude_addons?: DefaultAddon[];
	/** Constrains the screen dimensions of the generated fingerprint. */
	screen?: ScreenConstraint;
	/** Set a fixed window size instead of generating a random one. */
	window?: [number, number];
	/** Use a custom fpgen fingerprint. */
	fingerprint?: Record<string, any>;
	/** Opt into real fingerprint presets: `true` for a random bundled preset,
	 * or a preset object. */
	fingerprint_preset?: boolean | Record<string, any>;
	/** Firefox version to use. Defaults to the current Camoufox version. */
	ff_version?: number;
	/** Whether to run the browser in headless mode. Defaults to false.
	 * `true` is Firefox's own headless mode and starts no display; only
	 * `"virtual"` and `"virtual-gpu"` (Camoufox, NewBrowser and launchServer)
	 * start one. launchOptions() alone starts no display. */
	headless?: boolean;
	/** Whether to enable running scripts in the main world ("mw:" prefix). */
	main_world_eval?: boolean;
	/** Whether to allow addons to open new tabs. Defaults to false. */
	allow_addon_new_tab?: boolean;
	/** Custom Camoufox browser executable path. */
	executable_path?: string;
	/** Select a specific installed browser version ("official/beta.20",
	 * "beta.20", "134.0.2-beta.20"). Never downloaded. Defaults to the paired build. */
	browser?: string;
	/** Firefox user preferences to set. */
	firefox_user_prefs?: Record<string, any>;
	/** Proxy to use for the browser. */
	proxy?: ProxyConfig;
	/**
	 * Who resolves names behind a SOCKS5 proxy: "doh" (default), the browser,
	 * by DoH through the proxy; "exit", the proxy. See docs/proxy-dns.md.
	 */
	proxy_dns?: "doh" | "exit";
	/**
	 * Send the TLS ClientHello behind the SOCKS5 CONNECT request, before the
	 * proxy's reply. Only for a proxy that forwards those bytes; behind one
	 * that discards them every HTTPS connection hangs. See docs/proxy-dns.md.
	 */
	proxy_optimistic_data?: boolean;
	/** Cache previous pages, requests, etc (uses more memory). */
	enable_cache?: boolean;
	/** Arguments to pass to the browser. */
	args?: string[];
	/** Environment variables to set. Defaults to a copy of process.env. */
	env?: EnvVars;
	/** Suppress leak warnings for options you are deliberately overriding. */
	i_know_what_im_doing?: boolean;
	/** Prints the config being sent to Camoufox. */
	debug?: boolean;
	/** Virtual display number, e.g. ":99". Handled by Camoufox, NewBrowser and launchServer. */
	virtual_display?: string;
	/** Pin the browser to navigator.hardwareConcurrency cores (Linux/Windows).
	 * OFF by default -- it costs real CPU and serializes concurrent launches. */
	pin_cpu_cores?: boolean;
	/** Replace canvas and WebGL readback with random data, as
	 * privacy.resistFingerprinting does in LibreWolf, Tor Browser and Mullvad
	 * Browser. Stock Firefox does not, so it warns. By default (undefined) the
	 * identity on the host's OS claims the GPU the host renders with, uncovered;
	 * it is on whenever the identity claims another OS or another GPU
	 * (webgl_config, a preset's, or a host GPU fpgen never recorded), whose
	 * canvas would otherwise show the host. */
	canvas_noise?: boolean | null;
	/** Camoufox Pro key (cfp_live_...) for a Pro build. Defaults to
	 * CAMOUFOX_PRO_KEY, then the key `camoufox login` stored. A Pro build is
	 * launched with a lease minted with it (see docs/pro.md); the lease is
	 * released when the browser closes, or at exit when these options are
	 * launched without NewBrowser/Camoufox. */
	pro_key?: string;
	/** A Camoufox Pro profile's key (any name up to 64 characters). The browser
	 * presents the profile's identity, the same on every launch, and its state
	 * (cookies, storage, logins) is restored before the launch and synced back
	 * when it closes. Needs `os`; the launch is a persistent context. See
	 * docs/pro.md, "Profiles". */
	profile?: string;
	/** The warm plan a new `profile` is created with: `"none"` (the default
	 * with your own `proxy`) is the only plan whose state syncs to this
	 * machine; `"standard"` and `"continuous"` profiles are kept warm in the
	 * cloud and launch with their identity only. Left out, the API decides. */
	warm_plan?: "none" | "standard" | "continuous";
	/** A Camoufox Pro managed proxy: a `Managed` naming the provider, type,
	 * network and country wanted, `true` for the defaults, or `false` for none.
	 * Left out, a `profile` gets the default and a launch without one goes
	 * direct. With your own `proxy` there is none, and passing both throws.
	 * See docs/pro.md, "Managed proxies". */
	managed?: boolean | Managed;
	/** `false` renders WebGL, WebGPU and canvas on this machine's GPU for a
	 * Camoufox Pro Windows identity, instead of on a remote GPU. */
	farm_gpu?: false;
	/** The display's ICC colour profile, which ICC-tagged images are converted
	 * to (a page reads it from their decoded pixels): ICC bytes or a path, e.g.
	 * one recorded with GetICMProfileW on the machine the identity presents.
	 * `false` keeps the browser's own (built-in sRGB on a host without one).
	 * Default: an identity of another OS draws one from display-profiles.json
	 * for its OS and screen; an identity of the host's OS uses the host
	 * display's, as stock does. */
	display_profile?: DisplayProfileOption;
	/** Additional Firefox launch options, passed straight through to Playwright. */
	[key: string]: any;
}

/**
 * Builds the Playwright Firefox launch options for Camoufox.
 *
 * Accepts all Playwright Firefox launch options, along with the Camoufox ones
 * documented on {@link LaunchOptions}.
 */
/** What a launch opened along the way: a Pro lease, a managed proxy session. */
interface Held {
	lease: pro.Lease | null;
	proxy: ProxySession | null;
}

export async function launchOptions(
	options: LaunchOptions = {},
): Promise<Record<string, any>> {
	// A Camoufox Pro lease or proxy session opened along the way goes back if the build fails.
	const held: Held = { lease: null, proxy: null };
	try {
		return await buildLaunchOptions(options, held);
	} catch (error) {
		await held.lease?.release("error");
		await held.proxy?.release("error");
		throw error;
	}
}

const OS_CODE: Record<string, string> = {
	windows: "win",
	macos: "mac",
	linux: "lin",
};

/** The Firefox version of the build at `executablePath`, without Camoufox's release suffix. */
function firefoxVersion(executablePath: string): string {
	return resolveVerstr(executablePath).split("-", 1)[0];
}

async function buildLaunchOptions(
	{
		config,
		os: targetOsOption,
		block_images,
		block_webrtc,
		block_webgl,
		disable_coop,
		webgl_config,
		cpu,
		geoip,
		geoip_db,
		humanize,
		locale,
		addons,
		fonts,
		custom_fonts_only,
		exclude_addons,
		screen,
		window,
		fingerprint,
		fingerprint_preset,
		ff_version,
		headless,
		main_world_eval,
		allow_addon_new_tab,
		executable_path,
		browser,
		firefox_user_prefs,
		proxy,
		proxy_dns,
		proxy_optimistic_data,
		enable_cache,
		args,
		env,
		i_know_what_im_doing,
		debug,
		virtual_display,
		pin_cpu_cores,
		canvas_noise,
		pro_key,
		profile,
		warm_plan,
		managed,
		farm_gpu,
		display_profile,
		...passthrough
	}: LaunchOptions,
	held: Held,
): Promise<Record<string, any>> {
	utilsDeps.ensureBrowserProfileDir(env);

	// The launch fills these in, so it works on copies: a caller's object
	// reused for a second launch would otherwise carry the first identity's
	// values in, as if the caller had set them.
	config = { ...config };
	addons = [...(addons ?? [])];
	args = [...(args ?? [])];
	firefox_user_prefs = { ...firefox_user_prefs };

	// Set default values for optional arguments
	headless ??= false;
	// The caller's own prefs, before the launcher adds any: a pref the build
	// declares in launch.json never replaces one of these.
	const userPrefKeys = new Set(Object.keys(firefox_user_prefs));
	custom_fonts_only ??= false;
	i_know_what_im_doing ??= false;
	// Keep per-launch overrides isolated from the process environment and from
	// mappings supplied by callers. In particular, DISPLAY must not outlive the
	// virtual display that owns it.
	env = env == null ? ({ ...process.env } as EnvVars) : { ...env };
	// Here and not only in NewBrowser, so a caller that launches with these
	// options itself (Playwright's launch(), a Pro lease) gets the same GPU.
	headlessGpuEnv(headless, env);
	// CAMOUFOX_EXECUTABLE_PATH points every launch at a specific build without
	// threading the path through each call site; the CI runners set it.
	const envExecutable = (process.env.CAMOUFOX_EXECUTABLE_PATH ?? "").trim();
	if (browser) {
		if (executable_path || envExecutable) {
			throw new ValueError(
				`browser '${browser}' selects an installed build, but ` +
					`${executable_path ? "executable_path" : "CAMOUFOX_EXECUTABLE_PATH"} ` +
					"names a binary too. Pass one of them.",
			);
		}
		// A selected build is launched like a caller's own binary: its files
		// are read from beside it, and the paired build is neither used nor fetched.
		executable_path = utilsDeps.selectedLaunchPath(browser);
	} else if (executable_path == null && envExecutable) {
		executable_path = envExecutable;
	}
	if (typeof executable_path === "string") {
		executable_path = path.resolve(executable_path);
	}

	// The managed install is resolved lazily in Python (camoufox_path() may
	// download); here that download is async, so do it before any sync lookup.
	if (!executable_path) {
		await utilsDeps.ensureCamoufoxInstalled();
	}

	// A Pro build is recognised by its files, so the binary is resolved before
	// the lease.
	const resolvedExecutable = executable_path
		? String(executable_path)
		: utilsDeps.launchPath();

	// A Pro build does not start without a lease. The caller's own lease file,
	// if they hold one, wins, as every other variable in the environment does.
	const proBuild = pro.readBuild(
		buildFile(resolvedExecutable, "pro-build.json"),
	);
	const leased = Boolean(proBuild) && !(pro.LEASE_FILE_ENV in env);
	const proRequest: pro.LeaseRequest = {};
	if (profile !== undefined) proRequest.profile = profile;
	if (warm_plan !== undefined) {
		if (profile === undefined) {
			throw new ValueError("warm_plan applies to a profile: pass profile too.");
		}
		proRequest.warm_plan = warm_plan;
	}
	const wire = managedRequest(managed, { profile, proxy });
	// A Pro build's managed proxy is a section of its lease, and your own proxy tells the lease to
	// add none. A standard build has no lease: it opens a proxy session of its own, below, and only
	// when the launch asked for one, so nobody is put on a metered proxy they did not choose.
	let proxyWire: Managed | boolean | undefined;
	if (!proBuild) {
		if (wire !== undefined && wire !== false) proxyWire = wire;
	} else if (wire !== undefined && (leased || managed !== undefined)) {
		proRequest.managed = wire;
	}
	if (farm_gpu === false) proRequest.gpu = false;
	if (Object.keys(proRequest).length && !leased) {
		throw new ValueError(
			proBuild
				? `profile, warm_plan, managed and farm_gpu are lease options, and this launch carries its own ${pro.LEASE_FILE_ENV}.`
				: "profile, warm_plan and farm_gpu need a Camoufox Pro build (see docs/pro.md).",
		);
	}
	// What the lease adds to the environment, after every launch rule.
	const proEnv: EnvVars = {};

	if (profile !== undefined && proBuild) {
		if (typeof targetOsOption !== "string") {
			throw new ValueError(
				"A profile launch needs `os`: the one OS its identity presents.",
			);
		}
		checkValidOs(targetOsOption);
		if (
			fingerprint != null ||
			pyTruthy(fingerprint_preset) ||
			pyTruthy(config) ||
			passthrough.user_data_dir !== undefined ||
			passthrough.userDataDir !== undefined
		) {
			throw new ValueError(
				"A profile carries its own identity and browser state: pass no config, fingerprint, " +
					"fingerprint_preset or user_data_dir with it.",
			);
		}
		held.lease = await pro.acquire(
			proBuild,
			OS_CODE[targetOsOption],
			pro_key,
			proRequest,
		);
		const { identity, userDataDir } = await openProfile(
			held.lease,
			firefoxVersion(resolvedExecutable),
		);
		// The identity is the bundle's, whole: nothing is drawn for it here.
		config = identity.config;
		fingerprint = identity.fingerprint;
		targetOsOption = identity.os;
		ff_version = identity.ff_version;
		exclude_addons = identity.exclude_addons as DefaultAddon[];
		i_know_what_im_doing = true;
		Object.assign(firefox_user_prefs, identity.firefox_user_prefs);
		for (const key of Object.keys(identity.firefox_user_prefs)) {
			userPrefKeys.add(key);
		}
		passthrough.user_data_dir = userDataDir;
	}

	// Handle virtual display
	if (virtual_display) {
		env.DISPLAY = virtual_display;
		// Virtual display uses Xvfb (X11). If the host session forces Wayland via
		// env vars, GTK/Firefox may try Wayland and ignore DISPLAY.
		env.GDK_BACKEND = "x11";
		delete env.WAYLAND_DISPLAY;
		env.MOZ_ENABLE_WAYLAND = "0";
	}

	// Warn the user for manual config settings
	if (!i_know_what_im_doing) {
		warnManualConfig(config);
	}
	if (cpu !== undefined && cpu !== null) {
		targetOsOption = await osForCpu(cpu, targetOsOption);
	}
	const callerKeys: ReadonlySet<string> = new Set(Object.keys(config));

	// Snapshot which domains the USER set before fingerprint generation fills in
	// the rest. The post-generation corrections below must only touch generated
	// values, never override what the user passed.
	const userSetNavigator = isDomainSet(config, "navigator.");
	const userSetArch = isDomainSet(
		config,
		"navigator.platform",
		"navigator.oscpu",
	);
	const userSetScreenWindow = isDomainSet(config, "screen.", "window.");
	const userWindowPosition = new Set(
		["window.screenX", "window.screenY"].filter((k) => k in config),
	);
	const userSetWindowSize = isDomainSet(
		config,
		"window.outerWidth",
		"window.outerHeight",
		"window.innerWidth",
		"window.innerHeight",
	);
	const userSetMediaDevices = isDomainSet(config, "mediaDevices:");
	const userSetFonts = Boolean(fonts?.length) || isDomainSet(config, "fonts");
	const userSetVoices = isDomainSet(config, "voices", "voices:speechd");
	const userSetDnt = "navigator.doNotTrack" in config;
	const userSetGpc = "navigator.globalPrivacyControl" in config;
	const userSetAcceptEncoding = "headers.Accept-Encoding" in config;
	dropAudioSeed(config);

	// The salt that makes every seeded draw belong to this identity (see
	// fingerprints.identitySalt): stable when the caller pinned the identity --
	// a fingerprint, a preset object, or their own config naming the UA -- and
	// fresh otherwise.
	let salt: bigint | number;
	if (fingerprint != null) {
		salt = utilsDeps.identitySalt(fingerprint);
	} else if (isPlainObject(fingerprint_preset)) {
		salt = utilsDeps.identitySalt(fingerprint_preset);
	} else if ("navigator.userAgent" in config) {
		salt = utilsDeps.identitySalt({ ...config });
	} else {
		salt = utilsDeps.identitySalt();
	}

	// Assert the target OS is valid
	if (pyTruthy(targetOsOption)) {
		checkValidOs(targetOsOption as ListOrString);
	} else if (pyTruthy(webgl_config)) {
		// webgl_config requires OS to be set
		throw new ValueError("OS must be set when using webgl_config");
	}

	// The managed install is resolved lazily in Python (camoufox_path() may
	// download); here that download is async, so do it before any sync lookup.
	if (!executable_path) {
		await utilsDeps.ensureCamoufoxInstalled();
	}
	warnIfPackageOutdated();

	// The default addons are the ones that build bundles, beside its binary
	await utilsDeps.addDefaultAddons(
		addons,
		exclude_addons,
		executable_path ? String(executable_path) : utilsDeps.launchPath(),
	);

	// Confirm all addon paths are valid
	if (addons.length) {
		utilsDeps.confirmPaths(addons);
		config.addons = addons;
	}

	// Get the Firefox version
	let ffVersionStr: string;
	if (ff_version) {
		ffVersionStr = String(ff_version);
		LeakWarning.warn("ff_version", i_know_what_im_doing);
	} else {
		ffVersionStr = resolveVerstr(executable_path).split(".")[0];
	}

	// Generate a fingerprint
	let usedPreset = false;
	if (fingerprint != null) {
		// User passed a custom fingerprint
		if (!i_know_what_im_doing) {
			checkCustomFingerprint(fingerprint);
		}
	} else if (pyTruthy(fingerprint_preset)) {
		// User opted into real fingerprint presets
		const preset = isPlainObject(fingerprint_preset)
			? fingerprint_preset
			: await utilsDeps.getRandomPreset(targetOsOption, ffVersionStr);
		if (pyTruthy(preset)) {
			mergeInto(
				config,
				await utilsDeps.fromPreset(preset as any, ffVersionStr, salt),
			);
			usedPreset = true;
		}
	}

	// Bound the geometry to the real display. The generator only honours this
	// when its pool has a match, so it is re-applied after generation as well.
	// `headless` and "is there a display to probe" are separate questions.
	let screenCons: Screen | null = screen
		? toScreen(screen)
		: utilsDeps.hasDisplay(env)
			? utilsDeps.getScreenCons(headless)
			: null;

	// launchPersistentContext({viewport}) shows its pages at that size from the
	// first one, so a drawn identity is drawn around it: a window the recorded
	// chrome larger than the viewport, on a screen that holds that window.
	const launchViewport = boxSize(passthrough.viewport);
	const fitViewport =
		launchViewport !== null &&
		!userSetScreenWindow &&
		!usedPreset &&
		fingerprint == null;
	if (fitViewport) {
		screenCons = viewportScreenBound(
			launchViewport,
			targetOsOption,
			screenCons,
			window,
		);
	}

	if (!usedPreset && fingerprint == null) {
		// Default: synthetic generation via fpgen (infinite unique fingerprints)
		fingerprint = await utilsDeps.generateFingerprint({
			screen: screenCons ?? undefined,
			window,
			os: targetOsOption,
		});
	}

	if (!usedPreset && fingerprint != null) {
		// Inject the generated fingerprint into the config
		mergeInto(config, utilsDeps.fromFpgen(fingerprint, ffVersionStr));
	}

	const targetOs = getTargetOs(config);
	if (cpu !== undefined && cpu !== null) {
		Object.assign(config, coherence.resolveCpu(cpu, targetOs));
	}

	// fpgen.yml leaves devicePixelRatio unmapped, so the page reports the
	// rendering scale while the screen keeps fpgen's CSS sizes. A drawn ratio no
	// display offers is a browser zoom that shrank those sizes (1760x990 at
	// 1.0909 is a 1920x1080 monitor at 110%): it moves to the display's scale
	// with the geometry rescaled, so the screen is the display it was recorded
	// on. Here, before the display clamp and the available area are derived
	// from it.
	if (
		!usedPreset &&
		fingerprint != null &&
		typeof fingerprint === "object" &&
		!userSetScreenWindow
	) {
		const drawnDpr = (fingerprint as Record<string, any>).window
			?.devicePixelRatio;
		if (
			!("window.devicePixelRatio" in config) &&
			coherence.isZoomedRatio(drawnDpr, targetOs)
		) {
			// A caller's layout.css.devPixelsPerPx is the scale the page renders
			// at, so the ratio moves to that: otherwise the page reports one
			// devicePixelRatio and matches another in matchMedia('(resolution)').
			const callerScale = Number(
				firefox_user_prefs["layout.css.devPixelsPerPx"] ?? -1,
			);
			config["window.devicePixelRatio"] = drawnDpr;
			let scale = callerScale > 0 ? callerScale : undefined;
			if (fitViewport && launchViewport && scale === undefined) {
				// The screen was drawn to hold the viewport's window at the drawn
				// ratio, and a larger one shrinks it: the nearest display mode at
				// which it still does.
				const floor = screenFloor(
					targetOs,
					{ width: launchViewport[0], height: launchViewport[1] },
					window ? { width: window[0], height: window[1] } : null,
				);
				for (const step of coherence.PLAUSIBLE_DPR[targetOs]) {
					const holds = (["width", "height"] as const).every(
						(axis, at) =>
							coherence.roundHalfEven(
								(config[`screen.${axis}`] * drawnDpr) / step,
							) >= floor[at],
					);
					if (
						holds &&
						(scale === undefined ||
							Math.abs(step - drawnDpr) < Math.abs(scale - drawnDpr))
					)
						scale = step;
				}
			}
			coherence.repairDevicePixelRatio(config, targetOs, scale);
		}
	}

	// After the ratio moved, which rescales every CSS size: the viewport is in
	// the pixels the page reports, so its window is placed in them too.
	if (fitViewport && launchViewport && !window) {
		const [chromeW, chromeH] = VIEWPORT_WINDOW_CHROME[targetOs];
		placeWindow(
			config,
			launchViewport[0] + chromeW,
			launchViewport[1] + chromeH,
		);
	}

	if (leased) {
		held.lease ??= await pro.acquire(
			proBuild as pro.ProBuild,
			targetOs,
			pro_key,
			proRequest,
		);
		proEnv[pro.LEASE_FILE_ENV] = held.lease.path;
		const grants = held.lease.grants;
		if (grants.egress) {
			proxy = {
				server: grants.egress.server,
				username: grants.egress.username,
				password: grants.egress.password,
				// The managed proxy refuses local destinations, so they go direct.
				bypass: "localhost,127.0.0.1,::1,*.local",
			};
			geoip ??= grants.egress.exit_ip ?? true;
		}
		// A profile's bundle leaves timezone and locale to the exit it runs behind.
		if (grants.profile) geoip ??= true;
		if (grants.gpu) {
			proEnv[pro.RENDER_FILE_ENV] = held.lease.renderPath as string;
			Object.assign(firefox_user_prefs, grants.gpu.prefs);
			for (const key of Object.keys(grants.gpu.prefs)) userPrefKeys.add(key);
			// The farm draws the canvas on the identity's own OS, so there is nothing to cover.
			canvas_noise ??= false;
			// The farm is reached directly: the page's proxy is for the page, and one that cannot reach
			// the render gateway leaves every farm call waiting on a route that never opens.
			if (proxy) {
				const farmHost = new URL(grants.gpu.render.endpoint).hostname;
				const bypass = (proxy.bypass ?? "").split(",").filter(Boolean);
				proxy = { ...proxy, bypass: [...bypass, farmHost].join(",") };
			}
		}
	}

	if (proxyWire !== undefined) {
		held.proxy ??= await ProxySession.open(proxyWire, pro_key);
		proxy = held.proxy.proxy();
		geoip ??= held.proxy.egress.exit_ip ?? true;
	}

	// A preset whose screen is a phone viewport is not a real desktop device.
	if (!userSetScreenWindow && coherence.screenIsImplausible(config)) {
		coherence.repairScreenOrientation(config);
		utilsDeps.raiseScreenToModernFloor(config);
	}

	// Correct fingerprint inconsistencies that leak as headless /
	// impossible-geometry tells, unless the user is driving these themselves.
	if (!userSetArch) utilsDeps.fixNavigatorArch(config, targetOs);
	if (!userSetNavigator)
		utilsDeps.fixHardwareConcurrency(config, Boolean(pin_cpu_cores));
	if (!userSetScreenWindow) {
		// Lift netbook-era geometry to something current hardware reports,
		// before the display clamp below so a genuinely small real monitor still
		// wins (#729). Synthetic draws only: a preset is a real device.
		if (!usedPreset) {
			utilsDeps.raiseScreenToModernFloor(config);
		}
		// Headful on a real monitor only: this bound exists so the window fits
		// the screen it is drawn on. headless has no window to overflow, and
		// headless="virtual" reaches here as headless=false with a 1x1 Xvfb.
		if (headless === false && !virtual_display && screenCons) {
			const fit = physicalScale(config);
			utilsDeps.clampScreenToDisplay(
				config,
				(screenCons.maxWidth &&
					Math.trunc(screenCons.maxWidth / fit)) as number,
				(screenCons.maxHeight &&
					Math.trunc(screenCons.maxHeight / fit)) as number,
			);
		}
		utilsDeps.followBaselineProtection(config, targetOs);
		utilsDeps.clampWindowDimensions(config);
		utilsDeps.clampWindowPosition(config);
	} else {
		// A caller's screen without a caller's window: the drawn window is fitted
		// to it, as a real window fits its monitor.
		if (!userSetWindowSize) {
			utilsDeps.fitWindowToCallerScreen(
				config,
				targetOs,
				new Set(
					["window.screenX", "window.screenY"].filter(
						(k) => !userWindowPosition.has(k),
					),
				),
			);
		}
		// The caller drove the screen or the window, not always where the window
		// sits: a position drawn against the generated screen is moved onto the
		// caller's (window 1280 wide at x=206 on a 1382 screen), or every new
		// context drew another screen to hold it.
		utilsDeps.clampWindowPosition(
			config,
			new Set(
				["window.screenX", "window.screenY"].filter(
					(k) => !userWindowPosition.has(k),
				),
			),
		);
	}

	// Deliberately NOT setting window.history.length: browser/settings/camoufox.cfg runs
	// Firefox's stock max_entries, so the real value starts at 1 and grows with
	// each navigation; pinning it would contradict history.back().

	// Update fonts list
	if (fonts?.length) {
		config.fonts = fonts;
	}

	if (custom_fonts_only) {
		firefox_user_prefs["gfx.bundled-fonts.activate"] = 0;
		if (fonts?.length) {
			LeakWarning.warn("custom_fonts_only", i_know_what_im_doing);
		} else {
			throw new ValueError(
				"No custom fonts were passed, but `custom_fonts_only` is enabled.",
			);
		}
	} else if (!userSetFonts || !pyTruthy(config.fonts)) {
		// Draw the font subset HERE, after every identity fix-up above, so the
		// seed sees the final UA/screen/cores/GPU: the same presented identity
		// always gets the same font list (#442/#765).
		const osName = OS_NAMES[targetOs] ?? "macos";
		try {
			config.fonts = utilsDeps.generateRandomFontSubset(
				osName,
				utilsDeps.identitySeed(config, salt),
				// host's own OS on macOS/Windows: the real system fonts are used
				// (font-hijacker.patch keeps the bundle inactive), so only the OS
				// base is claimed
				(targetOs === "mac" || targetOs === "win") &&
					utilsDeps.hostOsKey() === targetOs,
			);
		} catch (e) {
			if (!isPyError(e, "OSError", "ValueError")) throw e;
			FallbackWarning.warn(
				"Drawing the font list",
				`every font fonts.json lists for ${targetOs}`,
				e,
				config["navigator.userAgent"],
			);
			updateFonts(config, targetOs);
		}
	}

	// After the draw, so a drawn list and a list the caller passes (a captured
	// enumeration, a profile's bundle) expand alike.
	if (targetOs === "win") {
		// Windows enumerates DirectWrite's families ("Arial", "Rockwell", "Sitka
		// Text"), and once its deferred font-info loader has landed a page can also
		// ask for the nameID 1/16 names of their faces (Arial Black, Rockwell Extra
		// Bold, the bare Sitka). The allowlist has to hold those names or it blocks
		// them for good: windowsLegacyFontFamilies maps each family to them. Arial
		// and Franklin Gothic ship with Windows, but Arial Narrow and Franklin
		// Gothic Demi/Heavy are faces Office adds to them, so
		// windowsOfficeLegacyFontFamilies applies only to a list that holds an
		// Office family.
		const expanded: string[] = [...(config.fonts || [])];
		const presented = new Set(expanded);
		const tables = [LAUNCHER_CONSTANTS.windowsLegacyFontFamilies];
		const office = fontUnitFamilies("win", "office");
		if (expanded.some((name) => office.has(name))) {
			tables.push(LAUNCHER_CONSTANTS.windowsOfficeLegacyFontFamilies);
		}
		for (const table of tables) {
			for (const [canonical, aliases] of Object.entries(table)) {
				if (!presented.has(canonical)) continue;
				for (const alias of aliases) {
					if (!presented.has(alias)) {
						expanded.push(alias);
						presented.add(alias);
					}
				}
			}
		}
		config.fonts = expanded;
	}

	// Draw the identity's media devices unless the caller set any mediaDevices:
	// key. An empty enumerateDevices() list is a headless tell; a wrong label
	// after a grant is a spoof tell.
	if (!userSetMediaDevices) {
		await utilsDeps.setMediaDevicesDefaults(config, salt);
	}

	// The output device's AudioContext.outputLatency, for an identity of
	// another OS (audio-output-latency.json).
	setOutputLatencyDefault(config, salt, targetOs, utilsDeps.hostOsKey());

	// The display's ICC profile, which tagged images are converted to
	// (display_profile.ts; display-profiles.json).
	applyDisplayProfile(
		firefox_user_prefs,
		userPrefKeys,
		display_profile,
		config,
		utilsDeps.identitySeed(config, salt),
		targetOs,
		utilsDeps.hostOsKey(),
		utilsDeps.installDir(),
	);

	// When the Windows legacy styled-family aliases land (fonts.detect timing).
	setWindowsAliasLoadDefault(config, targetOs, utilsDeps.hostOsKey());

	// Scrollbars: pin the look-and-feel to the claimed OS so headless == headed
	// == stock, and for Windows to the version the identity's font draw
	// presents (Win11 fonts with classic scrollbars is a pair no real machine
	// produces).
	if (targetOs === "win") {
		const presentedFonts: string[] = config.fonts || [];
		const windows11 =
			!presentedFonts.length ||
			presentedFonts.some((font) => WINDOWS_11_MARKER_FONTS.has(font));
		setInto(firefox_user_prefs, "ui.useOverlayScrollbars", windows11 ? 1 : 0);
	} else {
		setInto(firefox_user_prefs, "ui.useOverlayScrollbars", 1);
	}

	// Headless Firefox on Linux has no GTK: its look-and-feel is a table of
	// stand-ins (system colors, system fonts, drag threshold, scrollbar
	// behaviour) a page reads. A ui.* pref comes before that table, so headless
	// reads what stock reads on the desktop a Linux identity claims
	// (headless-desktop.json). Headed, GTK gives the desktop's own values.
	if (
		headless === true &&
		targetOs === "lin" &&
		utilsDeps.hostOsKey() === "lin"
	) {
		for (const [pref, value] of Object.entries(HEADLESS_DESKTOP.lin.prefs)) {
			setInto(firefox_user_prefs, pref, value);
		}
	}

	// Colour scheme: on its own OS the browser follows the desktop like stock
	// Firefox. An identity of another OS has no desktop to follow (a window reads
	// the host's theme, headless reads none), so it gets the claimed OS's
	// out-of-the-box setting, light. colorScheme or the pref overrides it.
	if (targetOs !== utilsDeps.hostOsKey()) {
		setInto(firefox_user_prefs, "ui.systemUsesDarkTheme", 0);
	}

	// Stock doubles a wheel's lines on Windows and Linux and never on macOS, and
	// a page reads the result in deltaY (docs/input-dispatch.md).
	setInto(
		firefox_user_prefs,
		"mousewheel.system_scroll_override.enabled",
		targetOs !== "mac",
	);

	// A Windows identity on another host: answers that come from the host
	// build's platform code are set to what stock Windows Firefox gives.
	if (targetOs === "win" && utilsDeps.hostOsKey() !== "win") {
		// Math.sin/cos/tan/pow as the Windows CRT computes them, to the last bit
		// (windows-crt-math.patch).
		setInto(firefox_user_prefs, "javascript.options.use_ucrt_math", true);

		// Keyboard: Windows' shortcut tables instead of GTK's text bindings, and
		// AltGr as keyCode 18 rather than 225 (windows-keyboard.patch).
		setInto(config, "input:windowsKeyboard", true);

		for (const [pref, value] of Object.entries(WINDOWS_BEHAVIOUR_PREFS)) {
			setInto(firefox_user_prefs, pref, value);
		}

		// WebCodecs H.264 encoding: Windows always has Media Foundation's
		// encoder, Linux Firefox only the system FFmpeg's. Not faked; see
		// launch_options in the Python launcher.
		if (utilsDeps.hostOsKey() === "lin" && !hasSystemAvcodec()) {
			LeakWarning.warn("no_h264_encoder", i_know_what_im_doing);
		}

		// The scrollbars pinned above are drawn by the host build's theme (GTK's
		// 12 px where Windows 10 draws 17): draw Windows' own, 4 Windows 10 or
		// 5 Windows 11 (17 px: only Windows' build reads a system metric).
		const overlay = firefox_user_prefs["ui.useOverlayScrollbars"];
		setInto(
			firefox_user_prefs,
			"widget.non-native-theme.scrollbar.style",
			overlay ? 5 : 4,
		);
	}

	// Per-character font fallback, LINUX ONLY: with async fallback on, the
	// first measurement of a character only one bundled family provides returns
	// the primary family's .notdef. macOS must NOT get this. The skip belongs to
	// the Linux platform code, so another OS's identity on a Linux host needs it
	// too.
	const hostOs = utilsDeps.hostOsKey();
	if (targetOs === "lin" || hostOs === "lin") {
		setInto(firefox_user_prefs, "gfx.font_rendering.fallback.async", false);
	}

	// Per-language and generic fonts: the build only has its own platform's
	// font.name-list defaults, so another OS's identity takes that OS's stock
	// values (with fallback-fonts-claimed-os.patch for the per-script table).
	// These and the settings below replace answers that come from the Linux
	// build's platform code (gfxPlatformGtk, FreeType, the GTK theme). Only a
	// Linux build has that code, so on a macOS or Windows host nothing is set.
	// A macOS identity gets the font defaults only: the values below were
	// measured against stock Windows alone (see utils.py).
	const rendersAnotherOs =
		hostOs === "lin" && (targetOs === "win" || targetOs === "mac");
	if (rendersAnotherOs) {
		for (const [pref, value] of Object.entries(stockFontPrefs(targetOs))) {
			setInto(firefox_user_prefs, pref, value);
		}
	}

	if (rendersAnotherOs && targetOs === "win") {
		// Line boxes: DirectWrite's ascent, descent and em height rather than
		// FreeType's pixel-rounded ones (font-metrics-windows.patch).
		setInto(config, "fonts:metrics", "windows");

		// canPlayType()/isTypeSupported() and decodingInfo() answer for Windows
		// instead of the host's decoders (#558), as stock Firefox 158 on
		// Windows 11 answers.
		setInto(config, "media:spoof_codecs", true);

		// Windows' system colours instead of the host theme's.
		for (const [pref, value] of Object.entries(WINDOWS_UI_COLORS)) {
			setInto(firefox_user_prefs, pref, value);
		}
	}

	// Storage quota, from the host's own disk (see stockProfileDiskCapacityKb).
	const quotaLimitKb = utilsDeps.stockProfileDiskCapacityKb();
	if (quotaLimitKb) {
		setInto(firefox_user_prefs, QUOTA_FIXED_LIMIT_PREF, quotaLimitKb);
	}

	// navigator.doNotTrack and navigator.globalPrivacyControl are pref-backed in
	// Firefox; spoofing them anywhere else leaves the wire (or the worker)
	// contradicting the API (daijro/camoufox#760). A stock Firefox 152 reports
	// "unspecified" and false, so generated values are dropped unless the
	// caller set them explicitly. screen.colorDepth is left as drawn.
	if (!userSetDnt) {
		delete config["navigator.doNotTrack"];
	}
	if (!userSetGpc) {
		delete config["navigator.globalPrivacyControl"];
	}
	const dnt = config["navigator.doNotTrack"];
	firefox_user_prefs["privacy.donottrackheader.enabled"] =
		dnt != null && pyStr(dnt) === "1";
	const gpc = config["navigator.globalPrivacyControl"];
	firefox_user_prefs["privacy.globalprivacycontrol.enabled"] =
		gpc != null ? pyTruthy(gpc) : false;

	// Accept-Encoding: Firefox's own value is already what the identity claims,
	// so the generated header is dropped unless the caller set it.
	if (!userSetAcceptEncoding) {
		delete config["headers.Accept-Encoding"];
	}

	// A proxied identity is a machine at the exit: a real proxy resolves the
	// exit through itself whenever geoip is available (Python's launch_options).
	if (
		geoip == null &&
		allowGeoip() &&
		pyTruthy(proxy) &&
		!(proxy?.server ?? "").includes("localhost") &&
		!isDomainSet(config, "geolocation")
	) {
		geoip = true;
	}

	// Set geolocation
	if (pyTruthy(geoip)) {
		geoipAllowed(); // Assert that geoip is allowed

		let geoipIp: string;
		if (geoip === true) {
			// Find the user's IP address
			geoipIp = proxy
				? await utilsDeps.publicIp(ProxyHelper.asString(proxy))
				: await utilsDeps.publicIp();
		} else {
			geoipIp = geoip as string;
		}

		// Spoof WebRTC if not blocked
		if (!block_webrtc) {
			if (validIPv4(geoipIp)) {
				setInto(config, "webrtc:ipv4", geoipIp);
			} else if (validIPv6(geoipIp)) {
				setInto(config, "webrtc:ipv6", geoipIp);
			}
		}

		const geolocation = await utilsDeps.getGeolocation(geoipIp, geoip_db);
		const geoConfig = geolocation.asConfig();
		for (const [key, value] of Object.entries(geoConfig)) {
			if (
				[
					"timezone",
					"locale:language",
					"locale:region",
					"locale:script",
				].includes(key)
			) {
				setInto(config, key, value);
			} else {
				config[key] = value;
			}
		}

		// Without a proxy, a site that has an IPv6 address sees this host's,
		// not the IPv4 address the identity was drawn from. Keep IPv6 only when
		// it places the host where the identity does; otherwise the browser
		// behaves as on an IPv4-only network.
		if (
			!proxy &&
			validIPv4(geoipIp) &&
			!(await keepsIPv6(geoConfig, geoip_db, i_know_what_im_doing))
		) {
			config["network:ipv4Only"] = true;
		}
	}

	// Geolocation asks as stock Firefox does: a site never granted reads
	// permissions.query 'prompt' and getCurrentPosition shows the prompt; the
	// identity's coordinates are what a granted site receives.
	if (
		// Raise a warning when a proxy is being used without spoofing
		// geolocation. This warning cannot be ignored with i_know_what_im_doing.
		pyTruthy(proxy) &&
		!(proxy?.server ?? "").includes("localhost") &&
		!isDomainSet(config, "geolocation")
	) {
		LeakWarning.warn("proxy_without_geoip");
	}

	// An HTTP proxy carries no UDP: WebRTC and HTTP/3 then act as on a machine
	// whose firewall drops every datagram, which few people's does. A SOCKS5
	// proxy with UDP ASSOCIATE sends them from the exit.
	if (proxy && proxyCarriesNoUdp(String(proxy.server ?? ""))) {
		LeakWarning.warn("proxy_http_no_udp", i_know_what_im_doing);
	}

	await applyProxyDns(
		proxy_dns,
		proxy,
		config,
		firefox_user_prefs,
		pyTruthy(geoip),
	);
	applyProxyOptimisticData(proxy_optimistic_data, proxy, firefox_user_prefs);

	// After geoip, which decides whether the machine has IPv6 at all.
	setHostIpv6Default(config, salt);

	// After geoip too: an identity given coordinates has location on.
	setLocationSettingDefault(config, salt, targetOs, utilsDeps.hostOsKey());

	// Set locale
	if (pyTruthy(locale)) {
		await handleLocales(locale as string | string[], config);
	}

	// Select the browser's UI locale to match the Intl locale. Always set: an
	// EMPTY value would follow the host OS locale.
	let requested: string;
	if (pyTruthy(config["locale:language"])) {
		requested = [
			config["locale:language"],
			config["locale:script"],
			config["locale:region"],
		]
			.filter((part) => pyTruthy(part))
			.join("-");
	} else {
		requested = "en-US";
	}
	setInto(firefox_user_prefs, "intl.locale.requested", requested);

	// Spoof the speech-synthesis voice list. This has to fail CLOSED: leaving
	// `voices` unset exposes every native voice on the box (#731). Drawn after
	// the locale is resolved: the Windows voice list is the display language's
	// pack.
	if (
		!userSetVoices ||
		(!("voices" in config) && !("voices:speechd" in config))
	) {
		const osNameV = OS_NAMES[targetOs] ?? "macos";
		let voiceLocale = config["navigator.language"];
		if (pyTruthy(config["locale:language"])) {
			voiceLocale = [config["locale:language"], config["locale:region"]]
				.filter((part) => pyTruthy(part))
				.join("-");
		}
		try {
			Object.assign(
				config,
				utilsDeps.drawVoiceConfig(
					osNameV,
					voiceLocale ?? null,
					utilsDeps.identitySeed(config, salt),
				),
			);
		} catch (e) {
			if (!isPyError(e, "OSError", "ValueError", "KeyError")) throw e;
			// An empty list still blocks the host's voices (see below), so a
			// generation failure degrades to "no voices" rather than "all of
			// the host's".
			FallbackWarning.warn(
				"Drawing the speech voices",
				"no speech voices",
				e,
				config["navigator.userAgent"],
			);
			config.voices = [];
		}
	}

	// Pin the block explicitly instead of relying on a non-empty list to imply
	// it. setInto leaves an explicit caller value alone.
	setInto(config, "voices:blockIfNotDefined", true);

	// humanize runs in the driver (_humanize_playwright.ts): checked here, and
	// nothing about it reaches the browser's config.
	normalize(humanize);

	// Enable the main world context creation
	if (main_world_eval) {
		setInto(config, "allowMainWorld", true);
	}

	// Allow addon open new tabs
	if (allow_addon_new_tab) {
		setInto(config, "allowAddonNewtab", true);
	}

	// Fresh profiles get a toggle's pref only when on. A persistent profile
	// may need the stock value written once to clear an earlier toggled value.
	if (block_images) {
		LeakWarning.warn("block_images", i_know_what_im_doing);
	}
	if (disable_coop) {
		LeakWarning.warn("disable_coop", i_know_what_im_doing);
	}
	const profileDir = (passthrough.user_data_dir ?? passthrough.userDataDir) as
		| string
		| undefined;
	for (const [on, pref, stock, toggled] of [
		[block_images, "permissions.default.image", 1, 2],
		[block_webrtc, "media.peerconnection.enabled", true, false],
		[
			disable_coop,
			"browser.tabs.remote.useCrossOriginOpenerPolicy",
			true,
			false,
		],
	] as [unknown, string, unknown, unknown][]) {
		setTogglePref(
			firefox_user_prefs,
			pref,
			Boolean(on),
			stock,
			toggled,
			profileDir,
		);
	}
	// A persistent context takes its context options here.
	if (passthrough.is_mobile || passthrough.isMobile) {
		LeakWarning.warn("is_mobile", i_know_what_im_doing);
	}

	// Drop values the source supplied that this identity cannot keep, before the
	// WebGL pool below defers to them. Here, not earlier, because the check
	// reads the core count and the screen, which the launch replaces above.
	warnKeptIncoherent(
		coherence.dropIncoherentSourceValues(config, targetOs, callerKeys),
	);

	const namedGpu = webgl_config?.length
		? webgl_config
		: [config["webGl:vendor"], config["webGl:renderer"]];
	const [coverCanvas, host] = await planRendering(
		targetOs,
		canvas_noise,
		pyTruthy(namedGpu[0]) && pyTruthy(namedGpu[1])
			? [namedGpu[0], namedGpu[1]]
			: null,
		Boolean(block_webgl),
		// With the lease this launch carries (minted above): a Pro build will not start without one.
		() =>
			utilsDeps.hostGpu(
				resolvedExecutable,
				headless,
				pro.LEASE_FILE_ENV in proEnv
					? { ...env, [pro.LEASE_FILE_ENV]: proEnv[pro.LEASE_FILE_ENV] }
					: env,
				firefox_user_prefs,
			),
	);
	if (coverCanvas) {
		addCanvasPlaceholder(firefox_user_prefs);
		LeakWarning.warn("canvas_noise", i_know_what_im_doing);
	}

	if (block_webgl) {
		firefox_user_prefs["webgl.disabled"] = true;
		LeakWarning.warn("block_webgl", i_know_what_im_doing);
	} else {
		let webglFp: Record<string, any>;
		const seed = () =>
			utilsDeps.identitySeed(config as Record<string, any>, salt);
		// A pair the caller named, or the preset's own GPU, keeps its name and
		// gets that device's recorded parameters. webglForGpu raises for a GPU
		// fpgen has never seen: the caller asked for something that does not exist.
		if (pyTruthy(webgl_config)) {
			const [vendor, renderer] = webgl_config as [string, string];
			webglFp = await utilsDeps.webglForGpu(targetOs, vendor, renderer, seed());
		} else if (
			pyTruthy(config["webGl:vendor"]) &&
			pyTruthy(config["webGl:renderer"])
		) {
			webglFp = await utilsDeps.webglForGpu(
				targetOs,
				config["webGl:vendor"],
				config["webGl:renderer"],
				seed(),
			);
		} else if (host) {
			// Claim the GPU the canvas really renders on.
			webglFp = await utilsDeps.webglForGpu(targetOs, ...host, seed());
		} else {
			// Synthetic path: keep the GPU coherent with the screen fpgen already
			// picked. Sampling the two independently yields pairs no real machine
			// ships -- a discrete desktop GPU behind a 1024x600 panel (#729).
			webglFp = await utilsDeps.sampleWebglForScreen(
				targetOs,
				config["screen.width"],
				config["screen.height"],
				seed(),
				config["navigator.hardwareConcurrency"],
				config,
			);
		}
		const enableWebgl2 = webglFp.webGl2Enabled;
		delete webglFp.webGl2Enabled;

		// Merge the WebGL fingerprint into the config
		mergeInto(config, webglFp);
		// Set the WebGL preferences
		mergeInto(firefox_user_prefs, {
			"webgl.enable-webgl2": enableWebgl2,
			"webgl.force-enabled": true,
		});
	}

	// The CPU follows the GPU, so it is drawn once the GPU is final. A CPU the
	// caller named that the GPU contradicts (a preset's, webgl_config's, the
	// host's) is no machine at all.
	if (cpu !== undefined && cpu !== null) {
		const conflict = coherence.cpuConflict(config, targetOs);
		if (conflict) throw new ValueError(`cpu=${pyRepr(cpu)}: ${conflict}`);
	}
	setCpuDefault(config, targetOs, salt);

	// Every identity passes the whole-identity checks, whatever built it. The
	// pools are sampled independently, so a machine that never existed can be
	// assembled from parts that are each fine on their own. See coherence.ts.
	const incoherent = coherence.apply(config, targetOs, callerKeys);
	warnKeptIncoherent(incoherent);
	if (incoherent.length && debug) {
		for (const violation of incoherent) {
			console.log(
				`Incoherent identity (${violation.rule}): ${violation.detail}`,
			);
		}
	}

	// The browser computes canvas, audio, Opus, wasm and NaNs as the claimed
	// CPU does (cpu-identity.patch). A build without the patch ignores the pref
	// and computes as the host does.
	const cpuPref = cpuIdentityPref(config);
	if (cpuPref && !("general.cpu_identity" in firefox_user_prefs)) {
		firefox_user_prefs["general.cpu_identity"] = cpuPref;
	}
	if (
		vpxRealtimeOnly(config, targetOs) &&
		!("media.libvpx.realtime_only" in firefox_user_prefs)
	) {
		firefox_user_prefs["media.libvpx.realtime_only"] = true;
	}

	// Render at the claimed display scale, so (resolution) and the CSS geometry
	// agree with devicePixelRatio as on the real machine (#933). That includes 1:
	// on a HiDPI host the host's own scale would otherwise reach (resolution).
	const dpr = Number(config["window.devicePixelRatio"]);
	if (dpr && !("layout.css.devPixelsPerPx" in firefox_user_prefs)) {
		firefox_user_prefs["layout.css.devPixelsPerPx"] = String(dpr);
	}
	if (headless === false && !virtual_display && screenCons) {
		const fit = physicalScale(config, firefox_user_prefs);
		for (const [axis, cap] of [
			["Width", screenCons.maxWidth],
			["Height", screenCons.maxHeight],
		] as const) {
			const size = config[`window.outer${axis}`];
			if (cap && size && size * fit > cap) {
				throw new Error(
					`window.outer${axis} ${size} at display scale ${fit} needs ${size * fit} pixels, ` +
						`but this monitor has ${cap}. Pass a smaller screen and window, or run headless.`,
				);
			}
		}
	}

	setWebgpu(
		firefox_user_prefs,
		targetOs,
		[config["webGl:vendor"], config["webGl:renderer"]],
		host,
	);

	// Cache previous pages, requests, etc (uses more memory)
	if (enable_cache) {
		mergeInto(firefox_user_prefs, CACHE_PREFS);
	}

	// Print the config if debug is enabled
	if (debug) {
		console.log("[DEBUG] Config:");
		console.log(inspect(config, { depth: null, sorted: true }));
	}

	applyLaunchRules(
		targetOs,
		config,
		firefox_user_prefs,
		userPrefKeys,
		env,
		executable_path,
	);
	// Validate the config
	warnIfExecutablePredatesPlaywright(executable_path);
	utilsDeps.validateConfig(config, executable_path);

	// A SOCKS5 proxy's credentials go to Juggler, not through Playwright, which
	// refuses them (socks5Auth).
	const [launchProxy, proxyAuth] = socks5Auth(proxy);

	// Prepare environment variables to pass to Camoufox
	const envVars: EnvVars = {
		...utilsDeps.getEnvVars(config, targetOs, executable_path),
		...getPrefEnvVars(firefox_user_prefs),
		...(proxyAuth ? proxyAuthEnv(proxyAuth) : {}),
		...env,
	};

	Object.assign(envVars, proEnv);

	const result: Record<string, any> = {
		executablePath: resolvedExecutable,
		args,
		env: envVars,
		firefoxUserPrefs: firefox_user_prefs,
		headless,
		...passthrough,
	};
	// Only include proxy if it's set (Playwright validates this)
	// https://github.com/coryking/camoufox/commit/1336e8e509e8c12a896a09d9ee51f131f739f106
	// Thanks @coryking
	if (launchProxy != null) {
		result.proxy = launchProxy;
	}

	return result;
}
