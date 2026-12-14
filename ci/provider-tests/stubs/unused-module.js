// Stand-in for third-party packages that v2.26.1 services import at load time
// (KMS encryption, email senders, Sentry, auth crypto) but that no spec in this
// lane calls. Any export is a no-op class/function, so `import { X }` and
// `new X()` work (flagged __esModule so TS import helpers pass it through
// unchanged); a spec that really uses one of these must mock it itself.
const stub = new Proxy(function UnusedModule() {}, {
  get: (target, key) => (key === '__esModule' ? true : key in target ? target[key] : stub),
  apply: () => stub,
  construct: () => stub,
});
module.exports = stub;
