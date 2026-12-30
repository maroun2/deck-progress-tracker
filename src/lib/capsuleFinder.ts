/**
 * Finds the React component Steam uses for every game tile.
 *
 * Steam's code is minified and its bundling changes, so no name, file or
 * module id can be relied on. Three independent ways are tried, each built
 * on something minification keeps (method names, prop names) or on what is
 * really rendered:
 *
 * 1. `exports`: webpack builds of Steam. The module exporting the portrait
 *    image class has one React.memo export, the tile.
 * 2. `usage`: builds with one merged scope (Steam beta since December 2026).
 *    Other components in that scope create the tile with the props `app`,
 *    `context`, `bShortLayout` and `bShowFriendsAsIcons`.
 * 3. `screen`: a tile already on screen. The nearest React.memo component
 *    with an `app` prop around a capsule image is the tile. Needs neither
 *    modules nor source text.
 *
 * No Steam / Decky imports, so it can be tested outside Steam.
 */

const REACT_MEMO = Symbol.for('react.memo');
const REACT_FIBER_KEY = '__reactFiber$';
const CLASS_COMPONENT_TAG = 1;
/** The tile is about 12 levels above its image. */
const MAX_FIBER_DEPTH = 40;
const TILE_PROPS = ['app', 'context', 'bShortLayout', 'bShowFriendsAsIcons'];

export type CapsuleSource = 'exports' | 'usage' | 'screen';

export interface FoundCapsule {
  component: any;
  source: CapsuleSource;
}

function read(container: any, name: string): any {
  try {
    return container[name];
  } catch (e) {
    return undefined; // not initialized yet
  }
}

function isFunctionMemo(value: any): boolean {
  return !!value && value.$$typeof === REACT_MEMO && typeof value.type === 'function';
}

export function isPortraitImageClass(value: any): boolean {
  return typeof value === 'function' && typeof value.prototype?.OnVerticalCapsuleLoad === 'function';
}

/** Steam's capsule image classes, portrait and landscape, both expose `GetAssetImage`. */
export function isCapsuleImageElement(el: any): boolean {
  const proto = el?.type?.prototype;
  return !!proto && typeof proto.GetAssetImage === 'function' && typeof proto.render === 'function';
}

function onlyOne(components: Set<any>): any | null {
  return components.size === 1 ? components.values().next().value : null;
}

export function findInExports(module: any): any | null {
  if (!module) return null;
  return onlyOne(new Set(Object.keys(module).map((name) => read(module, name)).filter(isFunctionMemo)));
}

/** The function behind a component: itself, or the one a memo wraps. */
function componentFunction(value: any) {
  if (typeof value === 'function') return value;
  return isFunctionMemo(value) ? value.type : null;
}

export function findByUsage(scope: any): any | null {
  if (!scope) return null;
  const names = Object.keys(scope);
  if (!names.some((name) => isPortraitImageClass(read(scope, name)))) return null;

  const found = new Set<any>();
  for (const name of names) {
    const value = read(scope, name);
    const fn = componentFunction(value);
    if (!fn) continue;
    let source: string;
    try {
      source = Function.prototype.toString.call(fn);
    } catch (e) {
      continue;
    }
    if (!TILE_PROPS.every((prop) => source.includes(prop))) continue;

    // Matches `jsx(X,{...})` and `createElement(X,{...})`
    const element = /\(([\w$]+),\{([^{}]*)\}/g;
    for (let match = element.exec(source); match; match = element.exec(source)) {
      const [, component, props] = match;
      if (TILE_PROPS.every((prop) => new RegExp(`(^|[,\\s])${prop}(:|,|$)`).test(props))) {
        const candidate = read(scope, component);
        if (isFunctionMemo(candidate)) found.add(candidate);
      }
    }
  }
  return onlyOne(found);
}

export function findOnScreen(images: Iterable<any>): any | null {
  const found = new Set<any>();
  for (const image of images) {
    const key = Object.keys(image).find((name) => name.startsWith(REACT_FIBER_KEY));
    let fiber = key ? image[key] : null;
    let insideCapsuleImage = false;
    for (let depth = 0; fiber && depth < MAX_FIBER_DEPTH; depth++, fiber = fiber.return) {
      if (fiber.tag === CLASS_COMPONENT_TAG && typeof fiber.stateNode?.GetAssetImage === 'function' && fiber.memoizedProps?.app) {
        insideCapsuleImage = true;
      } else if (insideCapsuleImage && isFunctionMemo(fiber.elementType) && fiber.memoizedProps?.app) {
        found.add(fiber.elementType);
        break;
      }
    }
  }
  return onlyOne(found);
}

export interface CapsuleSources {
  /** Webpack module exporting the portrait image class, if there is one. */
  module: () => any;
  /** Top-level scopes of Steam's bundles, on Decky versions that offer them. */
  scopes: () => Iterable<any>;
  /** All images in Steam's window. */
  images: () => Iterable<any>;
}

export function findCapsule(sources: CapsuleSources): FoundCapsule | null {
  const attempts: Array<[CapsuleSource, () => any | null]> = [
    ['exports', () => findInExports(sources.module())],
    ['usage', () => {
      for (const scope of sources.scopes()) {
        const component = findByUsage(scope);
        if (component) return component;
      }
      return null;
    }],
    ['screen', () => findOnScreen(sources.images())],
  ];
  for (const [source, attempt] of attempts) {
    try {
      const component = attempt();
      if (component) return { component, source };
    } catch (e) {
      // This way doesn't work in this Steam build, try the next one
    }
  }
  return null;
}
