/** Public API of `@gumply/sync-crypto`. */

export {
  FRAME_MAGIC,
  FRAME_HEADER_BYTES,
  KEY_EPOCH_BYTES,
  NONCE_BYTES,
  TAG_BYTES,
  MAX_KEY_EPOCH,
  frameAad,
  frameEpoch,
  encryptFrame,
  decryptFrame,
  importVaultKey,
  exportVaultKey,
  generateVaultKeyBytes,
  type FrameContext,
} from "./frames.js";

export {
  WRAPPED_VAULT_KEY_BYTES,
  generateAccountKeyPair,
  exportAccountPublicKey,
  importAccountPublicKey,
  exportAccountPrivateKey,
  importAccountPrivateKey,
  accountPublicKeyFromPrivateKey,
  wrapVaultKey,
  unwrapVaultKey,
  assertAccountBinding,
  type AccountKeyPair,
  type AccountPublicKey,
  type AccountBinding,
  type WrapVaultKeyParams,
  type UnwrapVaultKeyParams,
} from "./account.js";

export {
  RECOVERY_ENTROPY_BYTES,
  RECOVERY_WORD_COUNT,
  RECOVERY_CHECKSUM_BITS,
  generateRecoveryEntropy,
  recoveryEntropyToWords,
  recoveryWordsToEntropy,
  splitRecoveryWords,
  deriveRecoveryAesKey,
  recoveryAesKeyFromWords,
  wrapAccountPrivateKey,
  unwrapAccountPrivateKey,
  wrapPrivateKey,
  unwrapPrivateKey,
  generateRecoveryKey,
  type PrivateKeyWrapPurpose,
  type WrapPrivateKeyParams,
  type UnwrapPrivateKeyParams,
} from "./recovery.js";

export {
  ESTABLISH_CONTEXT,
  ESTABLISH_RESPONSE_CONTEXT,
  ESTABLISH_NONCE_BYTES,
  ESTABLISH_PROOF_BYTES,
  ESTABLISH_PUBLIC_KEY_BYTES,
  generateEstablishChallenge,
  establishmentInfo,
  computeEstablishmentProof,
  verifyEstablishmentProof,
  type EstablishChallenge,
  type EstablishBinding,
  type ComputeEstablishmentProofParams,
  type VerifyEstablishmentProofParams,
} from "./establish.js";

export {
  linkCommitment,
  linkTranscript,
  linkCode,
  linkSharedKey,
  sealLinkPayload,
  openLinkPayload,
  type LinkCommitmentParams,
  type LinkTranscriptParams,
  type LinkKeyParams,
  type LinkPayloadParams,
} from "./device-link.js";

export { BIP39_ENGLISH_WORDS } from "./wordlist.js";
export { detectX25519, assertX25519 } from "./platform.js";
export {
  toHex,
  fromHex,
  toBase64,
  fromBase64,
  constantTimeEqual,
} from "./bytes.js";
