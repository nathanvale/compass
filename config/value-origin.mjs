const typeWrappers = new Set([
  "TSAsExpression",
  "TSSatisfiesExpression",
  "TSNonNullExpression",
  "TSTypeAssertion",
  "TSInstantiationExpression",
]);
export const bare = (node) =>
  typeWrappers.has(node?.type) ? bare(node.expression) : node;
export const bareParent = (node) => {
  let current = node;
  while (current.parent && typeWrappers.has(current.parent.type))
    current = current.parent;
  return current;
};
const literalKey = (node) =>
  node?.type === "Literal" && typeof node.value === "string"
    ? node.value
    : node?.type === "TemplateLiteral" && node.expressions.length === 0
      ? node.quasis[0]?.value.cooked
      : undefined;
export const propertyName = (node, context, state) =>
  node.computed
    ? context
      ? knownString(context, node.property, state)
      : literalKey(node.property)
    : node.property.name;
export const scopeEntry = (context, node) => {
  for (
    let scope = context.sourceCode.getScope(node);
    scope;
    scope = scope.upper
  )
    if (scope.set.has(node.name)) return scope.set.get(node.name);
};
export const importedName = (specifier) =>
  specifier.type === "ImportSpecifier"
    ? (specifier.imported.name ?? specifier.imported.value)
    : undefined;
const globalModules = new Map([
  ["globalThis", { module: "global" }],
  ["Bun", { module: "bun" }],
  ["process", { module: "process" }],
]);
const moduleObject = (context, source) => {
  const value = knownString(context, source);
  return value === undefined
    ? undefined
    : { module: value.replace(/^node:/, "") };
};
const unboundGlobal = (name) =>
  globalModules.get(name) ?? { module: "global", name };
const memberOf = (base, name) => {
  if (base?.module && base.name === undefined) {
    if (base.module === "global") return unboundGlobal(name);
    if (base.module === "fs" && name === "promises")
      return { module: "fs/promises" };
    if (name === "default") return { module: base.module };
    return { module: base.module, name };
  }
  return { name };
};
const patternPropertyKey = (property, context) =>
  property.computed
    ? knownString(context, property.key)
    : property.key.type === "Literal"
      ? typeof property.key.value === "string"
        ? property.key.value
        : undefined
      : property.key.name;
const isOwnedProperty = (parent, node) =>
  parent?.type === "Property" &&
  (parent.value === node || parent.value?.left === node);
const nextPatternParent = (node) => {
  const parent = node.parent;
  if (parent?.type === "ObjectPattern") return parent;
  if (parent?.type === "VariableDeclarator" && parent.id === node)
    return parent;
  return parent?.type === "AssignmentPattern" && parent.left === node
    ? parent
    : undefined;
};
const stepProperty = (parent, steps, context) => {
  const key = patternPropertyKey(parent, context);
  if (key === undefined) return { next: undefined, failed: true };
  steps.push({ kind: "property", key });
  return { next: parent.parent, failed: false };
};
const stepArrayElement = (parent, current, steps) => {
  const index = parent.elements.indexOf(current);
  if (index === -1) return { next: undefined, failed: true };
  steps.push({ kind: "index", index });
  return { next: parent, failed: false };
};
const stepRestElement = (parent) =>
  parent.parent?.type === "ObjectPattern"
    ? { next: parent.parent, failed: false }
    : { next: undefined, failed: true };
const stepPattern = (current, steps, context) => {
  const parent = current.parent;
  if (isOwnedProperty(parent, current))
    return stepProperty(parent, steps, context);
  if (parent?.type === "ArrayPattern")
    return stepArrayElement(parent, current, steps);
  if (parent?.type === "RestElement" && parent.argument === current)
    return stepRestElement(parent);
  return { next: nextPatternParent(current), failed: false };
};
const patternKeys = (declarator, identifier, context) => {
  const steps = [];
  let current = identifier;
  while (current && current !== declarator) {
    const step = stepPattern(current, steps, context);
    if (step.failed) return undefined;
    current = step.next;
  }
  return current === declarator ? steps.reverse() : undefined;
};
const resolvePatternInit = (init, steps, next) => {
  let node = bare(init);
  let index = 0;
  while (index < steps.length && steps[index].kind === "index") {
    if (node?.type !== "ArrayExpression") return undefined;
    const element = node.elements[steps[index].index];
    if (!element || element.type === "SpreadElement") return undefined;
    node = bare(element);
    index += 1;
  }
  if (steps.slice(index).some((step) => step.kind !== "property"))
    return undefined;
  return steps
    .slice(index)
    .reduce((acc, step) => memberOf(acc, step.key), next(node));
};
const definitionTracers = {
  ImportBinding: (def) => {
    const source = def.parent.source ?? def.node.moduleReference?.expression;
    if (typeof source?.value !== "string") return undefined;
    const mod = source.value.replace(/^node:/, "");
    const name = importedName(def.node);
    if (mod === "fs" && name === "promises") return { module: "fs/promises" };
    if (name === "default") return { module: mod };
    return { module: mod, name };
  },
  Variable: (def, node, next, context) => {
    const { id, init } = def.node;
    if (id === def.name) return next(init) ?? { name: node.name };
    const steps = patternKeys(def.node, def.name, context);
    if (!steps) return { name: node.name };
    return resolvePatternInit(init, steps, next) ?? { name: node.name };
  },
};
const traceIdentifier = (node, next, context) => {
  const def = scopeEntry(context, node)?.defs[0];
  if (!def) return unboundGlobal(node.name);
  return (
    definitionTracers[def.type]?.(def, node, next, context) ?? {
      name: node.name,
    }
  );
};
const tracers = {
  Identifier: traceIdentifier,
  MemberExpression: (node, next, context) => {
    const name = propertyName(node, context);
    return typeof name === "string"
      ? memberOf(next(node.object), name)
      : undefined;
  },
  CallExpression: (node, next, context) => {
    const callee = next(node.callee);
    if (
      (callee?.module === "global" || callee?.module === "module") &&
      callee.name === "require"
    )
      return moduleObject(context, node.arguments[0]);
    if (callee?.module === "module" && callee.name === "createRequire")
      return { module: "module", name: "require" };
    return undefined;
  },
  ImportExpression: (node, _next, context) =>
    moduleObject(context, node.source),
  AwaitExpression: (node, next) => next(node.argument),
  ChainExpression: (node, next) => next(node.expression),
  SequenceExpression: (node, next) => next(node.expressions.at(-1)),
};
export const origin = (context, node, depth = 0) => {
  const inner = bare(node);
  return inner && depth < 8
    ? tracers[inner.type]?.(
        inner,
        (next) => origin(context, next, depth + 1),
        context,
      )
    : undefined;
};
const createBudget = () => ({ seen: new Set(), steps: 0 });
const staticTemplate = (context, node, state) => {
  const head = node.quasis[0]?.value.cooked;
  if (typeof head !== "string") return undefined;
  let out = head;
  for (let index = 0; index < node.expressions.length; index++) {
    const part = knownString(context, node.expressions[index], state);
    const tail = node.quasis[index + 1]?.value.cooked;
    if (part === undefined || typeof tail !== "string") return undefined;
    out += part + tail;
  }
  return out;
};
const comma = { type: "Literal", value: "," };
const foldAll = (context, nodes, state) => {
  const parts = nodes.map((node) => knownString(context, node, state));
  return parts.includes(undefined) ? undefined : parts;
};
const staticFolders = {
  Literal: (_context, node) =>
    typeof node.value === "string" ? node.value : undefined,
  TemplateLiteral: staticTemplate,
  BinaryExpression: (context, node, state) => {
    if (node.operator !== "+") return undefined;
    const left = knownString(context, node.left, state);
    const right = knownString(context, node.right, state);
    return left !== undefined && right !== undefined ? left + right : undefined;
  },
  CallExpression: (context, { callee, arguments: args }, state) => {
    if (
      callee.type !== "MemberExpression" ||
      callee.object.type !== "ArrayExpression" ||
      propertyName(callee, context, state) !== "join"
    )
      return undefined;
    const parts = foldAll(
      context,
      [...args, comma, ...callee.object.elements],
      state,
    );
    return parts?.slice(args.length + 1).join(parts[0]);
  },
  Identifier: (context, node, state) => {
    const def = scopeEntry(context, node)?.defs[0];
    if (
      def?.type !== "Variable" ||
      def.parent?.kind !== "const" ||
      def.node.id !== def.name ||
      state.seen.has(def.node)
    )
      return undefined;
    state.seen.add(def.node);
    const value = knownString(context, def.node.init, state);
    state.seen.delete(def.node);
    return value;
  },
};
export const knownString = (context, node, state = createBudget()) => {
  const inner = bare(node);
  if (!inner || state.steps >= 256) return undefined;
  state.steps += 1;
  return staticFolders[inner.type]?.(context, inner, state);
};
