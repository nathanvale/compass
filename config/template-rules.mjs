import { readdirSync } from "node:fs";
import { basename, dirname, resolve } from "node:path";
import { expectRules } from "./expect-rules.mjs";
import { withRuleDocs } from "./rule-docs.mjs";
import { knownString } from "./value-origin.mjs";

const localeNames = new Set(["localeCompare", "Collator"]);
const folding = new Set(["TemplateLiteral", "BinaryExpression"]);
const repositoryRoot = resolve(import.meta.dirname, "..");
const nestedScopeTypes = new Set([
  "FunctionDeclaration",
  "FunctionExpression",
  "ArrowFunctionExpression",
  "ClassDeclaration",
  "ClassExpression",
]);
const swallowedCatchMessage =
  "This catch turns a failure into an ordinary value. Repair: bind the error and return a tagged failure the caller must handle, or check the error's code before falling back.";

function childNodesOf(node, visitorKeys) {
  const keys = visitorKeys[node.type] ?? [];
  return keys.flatMap((key) => {
    const child = node[key];
    return Array.isArray(child) ? child : [child];
  });
}

function containsThrow(node, visitorKeys) {
  if (!node || typeof node !== "object") return false;
  if (node.type === "ThrowStatement") return true;
  if (nestedScopeTypes.has(node.type)) return false;
  return childNodesOf(node, visitorKeys).some((child) =>
    containsThrow(child, visitorKeys),
  );
}

function isCatchMember(callee) {
  if (callee?.type !== "MemberExpression") return false;
  if (!callee.computed) {
    return (
      callee.property.type === "Identifier" && callee.property.name === "catch"
    );
  }
  return (
    callee.property.type === "Literal" && callee.property.value === "catch"
  );
}

function isZeroParamCallback(node) {
  return (
    (node?.type === "ArrowFunctionExpression" ||
      node?.type === "FunctionExpression") &&
    node.params.length === 0
  );
}

function looseSourceFolder(context) {
  const file = context.filename;
  if (file === "<input>" || file === "<text>") return undefined;
  const folder = dirname(resolve(context.cwd, file));
  const rootDir = context.options[0]?.rootDir ?? repositoryRoot;
  return folder === resolve(rootDir, "src") ? folder : undefined;
}

function outermost(context, node) {
  return (
    !folding.has(node.parent?.type) ||
    knownString(context, node.parent) === undefined
  );
}

export default {
  rules: withRuleDocs({
    ...expectRules,
    "no-locale-compare": {
      meta: {
        type: "problem",
        schema: [],
        messages: {
          locale:
            "localeCompare and Intl.Collator tie distinct keys and follow the runtime collation. Repair: (a, b) => (a < b ? -1 : a > b ? 1 : 0)",
        },
      },
      create(context) {
        const report = (node, name) => {
          if (localeNames.has(name))
            context.report({ node, messageId: "locale" });
        };
        const constant = (node) => {
          if (outermost(context, node))
            report(node, knownString(context, node));
        };
        return {
          "MemberExpression[computed=false]"(node) {
            report(node.property, node.property.name);
          },
          "ObjectPattern > Property[computed=false]"(node) {
            report(node.key, node.key.name);
          },
          Literal: constant,
          TemplateLiteral: constant,
          "BinaryExpression[operator='+']": constant,
          "CallExpression[callee.property.name='join']": constant,
        };
      },
    },
    "no-loose-source-with-subjects": {
      meta: {
        type: "problem",
        schema: [
          {
            type: "object",
            properties: {
              exemptFiles: {
                type: "array",
                items: { type: "string" },
              },
              rootDir: {
                type: "string",
              },
            },
            additionalProperties: false,
          },
        ],
        messages: {
          looseSource:
            "Source file {{name}} sits loose in src/ alongside subject folders. Repair: move it into a subject folder (src/<subject>/) or src/shared/; only {{exempt}} stay at src/ root once subject folders exist.",
        },
      },
      create(context) {
        const folder = looseSourceFolder(context);
        if (folder === undefined) return {};
        const name = basename(context.filename);
        const exemptList = context.options[0]?.exemptFiles ?? [
          "cli.ts",
          "commands.ts",
        ];
        if (new Set(exemptList).has(name)) return {};
        const hasSubjectFolder = readdirSync(folder, {
          withFileTypes: true,
        }).some((entry) => entry.isDirectory() && !entry.name.startsWith("."));
        if (!hasSubjectFolder) return {};
        const exempt = formatExemptFiles(exemptList);
        return {
          Program(node) {
            context.report({
              node,
              messageId: "looseSource",
              data: { name, exempt },
            });
          },
        };
      },
    },
    "no-swallowed-catch": {
      meta: {
        type: "problem",
        schema: [],
        messages: {
          swallowed: swallowedCatchMessage,
        },
      },
      create(context) {
        const visitorKeys = context.sourceCode.visitorKeys;
        return {
          CatchClause(node) {
            if (node.param === null && !containsThrow(node.body, visitorKeys)) {
              context.report({ node, messageId: "swallowed" });
            }
          },
          CallExpression(node) {
            if (
              isCatchMember(node.callee) &&
              isZeroParamCallback(node.arguments[0])
            ) {
              context.report({ node, messageId: "swallowed" });
            }
          },
        };
      },
    },
  }),
};

function formatExemptFiles(files) {
  const paths = files.map((entry) => `src/${entry}`);
  if (paths.length === 0) return "no files";
  if (paths.length === 1) return paths[0];
  return `${paths.slice(0, -1).join(", ")} and ${paths.at(-1)}`;
}
