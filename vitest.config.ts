import { defineConfig } from 'vitest/config'
import type { Reporter } from 'vitest/node'

const minimumCoverage = 80
const coverageThresholds = {
  lines: minimumCoverage,
  statements: minimumCoverage,
  functions: minimumCoverage,
  branches: minimumCoverage
}
const requiredProjects = ['unit', 'integration', 'e2e'] as const

const completeRun: Reporter = {
  onTestRunEnd(testModules, _unhandledErrors, reason) {
    if (reason !== 'passed') return

    for (const name of requiredProjects) {
      const hasPassedTest = testModules.some(
        (module) => module.project.name === name && !module.children.allTests('passed').next().done
      )
      if (!hasPassedTest) {
        throw new Error(`Required test project has no passing tests: ${name}`)
      }
    }

    for (const module of testModules) {
      for (const test of module.children.allTests()) {
        if (test.result().state !== 'passed' || test.options.fails) {
          throw new Error(`Incomplete or expected-failure test: ${test.fullName}`)
        }
        if (test.diagnostic()?.retryCount) {
          throw new Error(`Test required a retry: ${test.fullName}`)
        }
      }
    }
  }
}

export default defineConfig({
  test: {
    watch: false,
    globals: false,
    environment: 'node',
    isolate: true,
    clearMocks: false,
    mockReset: true,
    restoreMocks: true,
    unstubEnvs: true,
    unstubGlobals: true,
    maxConcurrency: 1,
    sequence: {
      concurrent: false,
      shuffle: { tests: true }
    },
    retry: 0,
    allowOnly: false,
    passWithNoTests: false,
    dangerouslyIgnoreUnhandledErrors: false,
    expect: {
      requireAssertions: true
    },
    reporters: ['default', completeRun],
    projects: requiredProjects.map((name) => ({
      extends: true,
      test: {
        name,
        include: [`test/${name}/**/*.{test,spec}.?(c|m)[jt]s?(x)`]
      }
    })),
    coverage: {
      enabled: true,
      provider: 'v8',
      include: [
        'extensions/**/*.ts',
        'src/**/*.{js,jsx,mjs,cjs,ts,tsx,mts,cts}',
        'skills/statechart/scripts/**/*.{ts,mjs}',
        'skills/poteto-mode/scripts/watch-pr/**/*.ts'
      ],
      exclude: ['**/*.d.{ts,mts,cts}', '**/node_modules/**'],
      reporter: ['text', 'html', 'json-summary', 'lcov'],
      reportsDirectory: './coverage',
      clean: true,
      reportOnFailure: true,
      thresholds: {
        ...coverageThresholds,
        perFile: coverageThresholds,
        autoUpdate: false
      }
    }
  }
})
