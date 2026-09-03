/** @type {import('dependency-cruiser').IConfiguration} */
module.exports = {
  forbidden: [
    {
      name: "no-circular",
      severity: "error",
      from: {},
      to: { circular: true },
    },
    {
      name: "domain-cannot-import-application-or-infrastructure",
      severity: "error",
      from: { path: "(^|/)domain/" },
      to: {
        path: "(^|/)(application|infrastructure|api)/|packages/infra/src/postgres/",
      },
    },
    {
      name: "application-cannot-import-infrastructure",
      severity: "error",
      from: { path: "(^|/)application/" },
      to: {
        path: "(^|/)infrastructure/|packages/infra/src/postgres/",
      },
    },
    {
      name: "http-cannot-import-postgres",
      severity: "error",
      from: {
        path: "apps/kernel/src/http/",
        pathNot: "\\.(test|spec)\\.ts$",
      },
      to: {
        path: "(^|/)(infrastructure/postgres/|packages/infra/src/postgres/)",
      },
    },
    {
      name: "production-cannot-import-testkit",
      severity: "error",
      from: {
        path: "^(apps/kernel|packages/(shared|contracts|platform|iam|agent|infra))/",
        pathNot: ["apps/kernel/src/evaluation/", "\\.(test|spec)\\.ts$"],
      },
      to: { path: "packages/testkit/" },
    },
    {
      name: "database-libraries-only-in-infrastructure",
      severity: "error",
      from: {
        pathNot: [
          "(^|/)infrastructure/postgres/",
          "packages/infra/src/postgres/",
          "apps/kernel/src/(composition|database)/",
          "(^|/)test/",
          "(^|/)testing/",
          "\\.test\\.ts$",
        ],
      },
      to: {
        dependencyTypes: ["npm", "npm-no-pkg", "npm-unknown", "unknown"],
        path: "(^|/)(pg|kysely)(@|/|$)",
      },
    },
  ],
  options: {
    doNotFollow: { path: "node_modules" },
    exclude: "(^|/)(dist|coverage)/",
    tsConfig: { fileName: "tsconfig.base.json" },
    enhancedResolveOptions: { exportsFields: ["exports"] },
  },
};
