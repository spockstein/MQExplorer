import typescriptEslint from "@typescript-eslint/eslint-plugin";
import tsParser from "@typescript-eslint/parser";

export default [{
    files: ["**/*.ts"],
}, {
    // Scripts of the webview pages, which run in a browser
    files: ["media/*.js"],
    languageOptions: { ecmaVersion: 2022, sourceType: "script" },
    rules: { curly: "warn", eqeqeq: "warn", semi: "warn", "no-restricted-properties": ["error",
        { property: "innerHTML", message: "Set text, not HTML." },
        { property: "outerHTML", message: "Set text, not HTML." },
        { property: "insertAdjacentHTML", message: "Set text, not HTML." }] },
}, {
    files: ["**/*.ts"],
    plugins: {
        "@typescript-eslint": typescriptEslint,
    },

    languageOptions: {
        parser: tsParser,
        ecmaVersion: 2022,
        sourceType: "module",
    },

    rules: {
        "@typescript-eslint/naming-convention": ["warn", {
            selector: "import",
            format: ["camelCase", "PascalCase"],
        }],

        curly: "warn",
        eqeqeq: "warn",
        "no-throw-literal": "warn",
        semi: "warn",
    },
}];