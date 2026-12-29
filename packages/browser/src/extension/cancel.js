/* global chrome */
// Only a session made with --no-passkeys has this permission. Every request ends like one that the
// person cancels, so the site goes on with another way to sign in and no native dialog opens.
const passkeys = chrome.webAuthenticationProxy;
globalThis.refusesPasskeys = Promise.resolve(false);
if (passkeys) {
  const error = { name: "NotAllowedError", message: "The operation either timed out or was not allowed." };
  // The page may have given up on the request meanwhile.
  const late = () => {};
  passkeys.onGetRequest.addListener(({ requestId }) => { passkeys.completeGetRequest({ requestId, error }).catch(late); });
  passkeys.onCreateRequest.addListener(({ requestId }) => { passkeys.completeCreateRequest({ requestId, error }).catch(late); });
  passkeys.onIsUvpaaRequest.addListener(({ requestId }) => { passkeys.completeIsUvpaaRequest({ requestId, isUvpaa: false }).catch(late); });
  // A refusal comes as a rejection or as a text.
  globalThis.refusesPasskeys = passkeys.attach().then((refused) => !refused, () => false);
}
