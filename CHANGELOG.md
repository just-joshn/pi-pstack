# Changelog

## [2.0.0]

- Rebuild the package for Pi 1.10.0. Invoke skills with Pi's native `/skill:<name>` command.
- Put the Pi adaptor under `harness/pstack/pi/`. The guide is at `harness/pstack/pi/docs/harness/pi.md`.
- Add bounded Pi workers with per-call model selection and parent tool checks.
- Add Pi dialogs, a worker model catalog, and a current-session transcript locator.
- This is a breaking rebuild. Workers run within the parent turn. Detached workers, worker resume handles, and cloud provisioning are outside the supported contract.

See [npm](https://www.npmjs.com/package/@justjoshn/pstack-pi-adaptor?activeTab=versions) and [GitHub releases](https://github.com/just-joshn/pstack-pi-adaptor/releases) for earlier releases.
