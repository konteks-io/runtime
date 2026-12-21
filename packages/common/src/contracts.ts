/**
 * The boundary between the runtime and the shared contract package
 * (`@konteks/backstage-plugin-common`). Every wire type, schema and constant
 * the runtime uses is re-exported here under its shared name, so a rename in
 * the shared package changes only this file.
 *
 * Schemas follow the shared package's `<Name>Schema` convention. Types are
 * the wire names.
 */
export { AcpNativeObservationSchema } from "@konteks/backstage-plugin-common/remote-instance-internal";
export {
  RuntimeFailureObservationSchema,
  RuntimeFailureReceiptSchema,
  REMOTE_RUNTIME_FAILURE_MIN_CORE_CONTRACT_VERSION,
  RUNTIME_FAILURE_OBSERVATION_MAX_BYTES,
} from "@konteks/backstage-plugin-common/remote-instance-internal";
export type {
  RuntimeFailureObservation,
  RuntimeFailureReceipt,
} from "@konteks/backstage-plugin-common/remote-instance-internal";
export { CoordinationAgentToolNames, NativeCoordinationInvocationSchema, coordinationPayloadHash } from "@konteks/backstage-plugin-common";
export type { NativeCoordinationInvocation } from "@konteks/backstage-plugin-common";
export {
  DirectModelSelectionSchema,
  DirectModelSelectionPolicySchema,
  directModelSelectionsEqual,
  REMOTE_DIRECT_MODEL_FALLBACK_CAPABILITY,
  REMOTE_DIRECT_MODEL_FALLBACK_MIN_CORE_CONTRACT_VERSION,
  REMOTE_PERMISSION_ANSWER_CAPABILITY,
  REMOTE_DELIVERY_PERMISSION_ANSWER_CAPABILITY,
  CORE_PERMISSION_ANSWER_PRODUCER,
} from "@konteks/backstage-plugin-common/remote-instance-internal";
export type {
  DirectModelSelection,
  DirectModelSelectionPolicy,
} from "@konteks/backstage-plugin-common/remote-instance-internal";
export { RuntimeRoleSchema, RemoteWorkKindSchema } from "@konteks/backstage-plugin-common";
export type {
  RuntimePermissionAnswerDeliveryRequest,
  NativeCancellationReceipt,
  NativeCancellationReceiptResult,
  RuntimeCancellationDeliveryRequest,
  RemoteExecutionRevisionControlIntent,
  RemoteExecutionRevisionControlDeliveryRequest,
  NativeExecutionRevisionFenceReceipt,
  NativeExecutionRevisionFenceReceiptRequest,
  NativeExecutionRevisionFenceReceiptResult,
  RemoteExecutionOperationDisposition,
  RemoteExecutionAuthorityView,
  RemoteExecutionOperationPermitClaims,
  RemoteExecutionAdmissionClaims,
  RemoteExecutionConsumeRequest,
  RemoteExecutionCheckRequest,
  RemoteAuthorizedOperation,
  RemoteExecutionReadyRequest,
  RemoteExecutionReadyResult,
  RemoteAssignmentInputsEnvelope,
  RemoteFileEntry,
  RemoteFileTree,
  RemoteDeliveryResultCandidate,
  RemoteDeliveryAcceptanceReceipt,
  RemoteTransferBinding,
  RemoteTransferManifest,
  RemoteSkillCatalog,
  // State model and projections
  RemoteWorkKind,
  RuntimeRole,
  OwnershipScope,
  ConnectedAgentView,
  RuntimeUtilization,
  RemoteInstanceView,
  // Provisioning, readiness, lease
  RemoteInstanceActivationExchangeRequest,
  RemoteInstanceActivationExchangeResult,
  RemoteInstanceActivationRecoveryRequest,
  RemoteInstanceActivationRecoveryResult,
  RemoteSignedBundleManifest,
  RemoteNativeArtifact,
  AgentModelCapabilityMapping,
  AgentModelOfferedValuesSnapshot,
  RemoteInstanceProvisioningCredentialRefreshRequest,
  RemoteInstanceProvisioningCredentialRefreshResult,
  RemoteInstanceReadinessRequest,
  // Reconnect and recovery
  RemoteRuntimeOwnerResolveResult,
  RemoteReconciliationConnection,
  RemoteReconciliationAppliedRequest,
  RemoteReconciliationAppliedResult,
  RemoteRecoveryEvidence,
  RemoteReconciliationDecisionResult,
  RemoteReconnectIntentSnapshot,
  RemoteInstanceReconnectRequest,
  RecoveryDecision,
  RemoteInstanceReconciliationManifest,
  // Relay transport
  RelayChannel,
  ToCoreRelayFrame,
  ToRuntimeRelayFrame,
  RelayAck,
  RelayHandshakeRequest,
  RelayHandshakeResult,
  RelayRuntimeHandshakeResult,
  RelayReplayRequest,
  ControlAck,
  DrainDirective,
  VersionPolicy,
  HeartbeatMessage,
  HeartbeatResult,
  AssignmentPull,
  WorkAvailable,
  AssignmentClaim,
  ClaimResult,
  BoundedJsonValue,
  AssignmentReport,
  ReportAck,
  CancelDirective,
  SupportChunk,
  AcpJsonRpcError,
  SessionToCoreMessage,
  SessionToRuntimeMessage,
  // Closed control protocol
  DesiredConfigurationEnvelope,
  DesiredConfigurationAck,
  VersionAcknowledgement,
  InstanceKeyRotationChallenge,
  InstanceKeyRotationComplete,
  EraseDirective,
  EraseReceipt,
  // Work protocol
  RemoteWorkAssignment,
  RemoteSessionLabel,
  // Permissions
  PendingPermissionView,
  PlanningControllerTerminalDirective,
  PlanningControllerDirectivePullRequest,
  PlanningControllerDirectivePullResult,
  // Economics
  AgentTurnUsageObservation,
} from "@konteks/backstage-plugin-common/remote-instance-internal";

// Logical assignment identities. Authentication and accepting owners remain separate.
export {
  RemoteDeliveryExecutionAuthorityViewSchema, RemoteDeliveryAdmissionClaimsSchema,
  verifyRemoteDeliveryOperationSignature, verifyRemoteDeliveryAdmission, verifyRemoteDeliveryAdmissionEvidence, verifyRemoteDeliveryCheckLease,
} from "@konteks/backstage-plugin-common/remote-instance-internal";
export type {
  RemoteDeliveryExecutionAuthorityView, RemoteDeliveryAdmissionClaims, RemoteDeliveryOperationPermitClaims,
} from "@konteks/backstage-plugin-common/remote-instance-internal";
export {
  RuntimePermissionAnswerDeliveryRequestSchema,
  runtimePermissionAnswerMatches,
  computeRemoteExecutionOperationDigest,
  RuntimeCancellationIntentSchema,
  NativeCancellationReceiptSchema,
  NativeCancellationReceiptRequestSchema,
  NativeCancellationReceiptResultSchema,
  runtimeCancellationIntentDigest,
  RuntimeCancellationDeliveryRequestSchema,
  REMOTE_CANCELLATION_DELIVERY_CAPABILITY,
  // A coding agent login the person starts on this machine from the site.
  REMOTE_AGENT_LOGIN_CAPABILITY,
  REMOTE_AGENT_LOGIN_BROWSER_CAPABILITY,
  RuntimeAgentLoginDeliveryRequestSchema,
  type RuntimeAgentLoginDeliveryRequest,
  RuntimeAgentLoginReportSchema,
  REMOTE_RUNTIME_UPDATE_CAPABILITY,
  // Core's nudge that work is queued: pull now, not on the next 5 s pull.
  REMOTE_ASSIGNMENT_AVAILABLE_DELIVERY_CAPABILITY,
  REMOTE_ASSIGNMENT_AVAILABLE_MIN_CORE_CONTRACT_VERSION,
  RuntimeAssignmentAvailableDeliveryRequestSchema,
  type RuntimeAssignmentAvailableDeliveryRequest,
  RuntimeUpdateIntentSchema,
  RuntimeUpdateDeliveryRequestSchema,
  RuntimeUpdateReportSchema,
  RuntimeUpdateFailureSchema,
  RuntimeUpdateLocalBeginRequestSchema,
  RuntimeUpdateLocalBeginResultSchema,
  REMOTE_RUNTIME_UPDATE_PROGRESS_MIN_CORE_CONTRACT_VERSION,
  type RuntimeUpdateIntent,
  type RuntimeUpdateDeliveryRequest,
  type RuntimeUpdateReport,
  type RuntimeUpdateFailure,
  type RuntimeUpdateLocalBeginRequest,
  type RuntimeUpdateLocalBeginResult,
  AgentLoginUserCodeSchema,
  agentLoginUrlAllowed,
  // OpenCode's sign-ins the site may start.
  REMOTE_AGENT_LOGIN_OPENCODE_CAPABILITY,
  OPENCODE_LOGIN_OPTIONS,
  OPENCODE_LOGIN_OPTION_IDS,
  OpenCodeLoginOptionIdSchema,
  type OpenCodeLoginOptionId,
  type OpenCodeLoginOption,
  openCodeLoginOptionCapability,
  OpenCodeLoginUserCodeSchema,
  agentLoginMethod,
  // Google Antigravity's sign-ins: Gemini Enterprise from the site with its
  // Google Cloud project; any agent's option.
  REMOTE_AGENT_LOGIN_ANTIGRAVITY_CAPABILITY,
  ANTIGRAVITY_LOGIN_OPTIONS,
  type AntigravityLoginOptionId,
  antigravityLoginOptionCapability,
  AgentLoginOptionIdSchema,
  type AgentLoginOptionId,
  AgentLoginGcpSchema,
  type AgentLoginGcp,
  GoogleCloudProjectIdSchema,
  GeminiEnterpriseLocationSchema,
  GEMINI_ENTERPRISE_LOCATIONS,
  type AgentLoginFailure,
  // A step the connector brings to the front on the computer for a site-started action.
  REMOTE_AGENT_LOGIN_ON_COMPUTER_CAPABILITY,
  ON_COMPUTER_LOGIN_OPTION,
  type OnComputerStep,
  // A connected agent's credentials and the money basis of a turn.
  ConnectedAgentCredentialSchema,
  type ConnectedAgentCredential,
  MAX_CONNECTED_AGENT_CREDENTIALS,
  // A fetched host agent's download state.
  HostAgentDownloadSchema,
  type HostAgentDownload,
  remoteMoneyBasisFor,
  type RemoteMoneyBasis,
  REMOTE_OPENCODE_FREE_MODELS_CAPABILITY,
  // The Core wire-contract version signed into the desired configuration:
  // this build reads `coreContractVersion` and advertises the capability that
  // asks Core for it.
  REMOTE_CORE_CONTRACT_CAPABILITY,
  REMOTE_ENGINEERING_MEMORY_MIN_CORE_CONTRACT_VERSION,
  coreContractAtLeast,
  // The first contract whose Core reads a heartbeat's `previews`.
  REMOTE_PREVIEW_ACTIVITY_MIN_CORE_CONTRACT_VERSION,
  // The first contract whose Core reads a heartbeat's `availability`; an
  // older Core refuses the whole heartbeat on the unknown field.
  REMOTE_CONNECTOR_AVAILABILITY_MIN_CORE_CONTRACT_VERSION,
  RemoteExecutionRevisionControlIntentSchema,
  computeExecutionRevisionControlIntentDigest,
  RemoteExecutionRevisionControlDeliveryRequestSchema,
  executionRevisionControlSigningBytes,
  NativeExecutionRevisionFenceReceiptSchema,
  NativeExecutionRevisionFenceReceiptRequestSchema,
  NativeExecutionRevisionFenceReceiptResultSchema,
  RemoteExecutionAuthorityViewSchema,
  RemoteExecutionAdmissionClaimsSchema,
  RemoteExecutionConsumeRequestSchema,
  RemoteExecutionConsumeResultSchema,
  RemoteExecutionCheckRequestSchema,
  RemoteExecutionCheckResultSchema,
  RemoteAuthorizedOperationSchema,
  verifyRemoteExecutionOperationSignature,
  verifyRemoteExecutionAdmission, verifyRemoteExecutionAdmissionEvidence,
  verifyRemoteExecutionCheckLease,
  remoteExecutionInstanceProofSubject,
  REMOTE_EXECUTION_PERMITS_CAPABILITY,
  REMOTE_DELIVERY_PERMITS_CAPABILITY,
  LogicalAssignmentRequestFrameSchema, AssignmentRequestOriginSchema, AssignmentClaimSchema,
  AssignmentRequestReferenceSchema, AssignmentRequestFrameSchema, logicalAssignmentRequestDigest,
} from "@konteks/backstage-plugin-common/remote-instance-internal";
export type {
  LogicalAssignmentRequestFrame, AssignmentRequestFrame, AssignmentRequestOrigin, AssignmentRequestReference,
} from "@konteks/backstage-plugin-common/remote-instance-internal";

// Pending claim recovery inventory. Parsing proves local relations only:
// Core authority, coverage and pre-execution qualification remain owner checks.
export {
  PendingClaimRequestSchema, derivePendingClaimReference,
} from "@konteks/backstage-plugin-common/remote-instance-internal";
export type {
  PendingClaimRequest,
} from "@konteks/backstage-plugin-common/remote-instance-internal";

// Correlated transport replies. Acceptance of an envelope is not domain proof.
export {
  AssignmentTransportReplySchema, AssignmentResponseReferenceSchema,
  AssignmentRequestKindSchema, logicalAssignmentResponseDigest,
  LogicalAssignmentReplyFrameSchema, AssignmentReplyFrameSchema,
} from "@konteks/backstage-plugin-common/remote-instance-internal";
export type {
  AssignmentTransportReply,
  AssignmentReplyFrame,
} from "@konteks/backstage-plugin-common/remote-instance-internal";

// The native HTTPS carrier. Establishing native's own authority, never a relay's.
export {
  NativeAssignmentRequestSchema, NativeAssignmentResultSchema,
  NativeAssignmentAckRequestSchema, NativeAssignmentAckResultSchema,
  NativeCoreRequestAckSchema,
} from "@konteks/backstage-plugin-common/remote-instance-internal";
export type {
  NativeAssignmentResult,
  NativeAssignmentAckResult,
} from "@konteks/backstage-plugin-common/remote-instance-internal";

export {
  RemoteExecutionReadyRequestSchema,
  RemoteExecutionReadyResultSchema,
  RemoteAssignmentInputsEnvelopeSchema,
  RemoteAssignmentInputsPrepareRequestSchema,
  RemoteAssignmentInputsReadRequestSchema,
  RemoteRepositoryFetchRequestSchema,
  computeRemoteAssignmentInputSelectionDigest,
  computeRemoteSkillCatalogDigest,
  REMOTE_INPUT_METADATA_MAX_BYTES,
  REMOTE_INPUT_TREE_MAX_BYTES,
  REMOTE_REPOSITORY_BUNDLE_MAX_BYTES,
  remoteControlSigningBytes,
  RemoteControlSigningKeySchema,
  REMOTE_FILE_TREE_LIMITS,
  REMOTE_INSTANCE_LIMITS,
  RemoteFileTreeSchema,
  RemoteDeliveryResultCandidateSchema,
  RemoteDeliveryOutputPrepareRequestSchema,
  RemoteDeliveryOutputPrepareResultSchema,
  RemoteDeliveryOutputCommitRequestSchema,
  RemoteDeliveryAcceptanceReceiptSchema,
  RemoteDeliveryOutputStatusRequestSchema,
  RemoteDeliveryOutputStatusResultSchema,
  computeRemoteDeliveryOutputDigest,
  RemoteTransferPathSchema,
  RemoteNativeArtifactSchema,
  AgentModelOfferedValuesSnapshotSchema,
  agentModelCapabilityMappingSigningBytes,
  computeAgentModelCapabilityMappingDigest,
  computeAgentModelOfferedValuesSnapshotDigest,
  catalogueModelAuthority,
  RemoteTransferBindingSchema,
  RemoteTransferManifestSchema,
  RemoteSkillCatalogSchema,
  computeRemoteFileTreeDigest,
  computeRemoteTransferManifestDigest,
  validateRemoteTransfer,
  // Strict parsers for every trust boundary the runtime validates.
  RemoteInstanceActivationExchangeResultSchema,
  RemoteInstanceActivationRecoveryResultSchema,
  RemoteSignedBundleManifestSchema,
  computeBundleManifestDigest,
  bundleManifestSigningBytes,
  verifyBundleManifestTrust,
  RemoteInstanceProvisioningCredentialRefreshResultSchema,
  RemoteInstanceReconciliationManifestSchema,
  RemoteInstanceReconnectRequestSchema,
  RemoteRuntimeOwnerResolveRequestSchema,
  RemoteRuntimeOwnerResolveResultSchema,
  RemoteReconciliationAppliedRequestSchema,
  RemoteReconciliationConnectionSchema,
  RemoteReconciliationAppliedResultSchema,
  RemoteRecoveryEvidenceSchema,
  computeRemoteRecoveryEvidenceDigest,
  remoteRecoveryEvidenceIdentityKey,
  RemoteReconnectIntentSnapshotSchema,
  RemoteReconciliationReceiptSnapshotSchema,
  computeRemoteReconciliationManifestDigest,
  computeRemoteReconciliationReceiptDigest,
  computeRemoteReconnectSnapshotDigest,
  computeRemoteReconciliationReceiptSnapshotDigest,
  ToRuntimeRelayFrameSchema,
  ToCoreRelayFrameSchema,
  RelayAckSchema,
  RelayRuntimeHandshakeResultSchema,
  RelayReplayRequestSchema,
  RemoteWorkAssignmentSchema,
  REMOTE_SESSION_LABEL_CAPABILITY,
  RemoteSessionLabelSchema,
  WorkAvailableSchema,
  ClaimResultSchema,
  ReportAckSchema,
  CancelDirectiveSchema,
  DrainDirectiveSchema,
  VersionPolicySchema,
  DesiredConfigurationEnvelopeSchema,
  DesiredConfigurationSchema,
  DesiredConfigurationAckSchema,
  DesiredConfigurationAckResultSchema,
  InstanceKeyRotationChallengeSchema,
  EraseDirectiveSchema,
  SessionToRuntimeMessageSchema,
  SessionToCoreMessageSchema,
  PendingPermissionViewSchema,
  PlanningControllerTerminalDirectiveSchema,
  PlanningControllerDirectivePullRequestSchema,
  PlanningControllerDirectivePullResultSchema,
  planningControllerTerminalDirectiveSigningBytes,
  BoundedJsonValueSchema,
  AgentTurnUsageObservationSchema,
  HeartbeatMessageSchema,
  HeartbeatResultSchema,
  RemoteAgentCapabilityRedeemRequestSchema,
  RemoteAgentCapabilityRedeemResultSchema,
  RemoteInstanceLeaseClaimsSchema,
  RemoteLeaseModeSchema,
  AssignmentPullSchema,
  AssignmentReportSchema,
  ConnectedAgentViewSchema,
  // The instance-proof audience, shared so neither Core nor the supervisor
  // derives it on its own.
  REMOTE_INSTANCE_PROOF_AUDIENCE,
  DiagnosticCarrierCompanionSchema,
  DiagnosticCarrierCompanionDeliveryRequestSchema,
  diagnosticCarrierCompanionSigningBytes,
} from "@konteks/backstage-plugin-common/remote-instance-internal";
export type {
  DiagnosticCarrierCompanion,
  DiagnosticCarrierCompanionDeliveryRequest,
} from "@konteks/backstage-plugin-common/remote-instance-internal";

/**
 * Wire constants the shared package owns (platforms, protocol version, lease
 * audience), so the runtime never hard-codes a value the control plane also
 * owns.
 */
export {
  RemotePlatformSchema,
  REMOTE_INSTANCE_PROTOCOL_VERSION,
  REMOTE_LEASE_AUDIENCE as REMOTE_INSTANCE_LEASE_AUDIENCE,
} from "@konteks/backstage-plugin-common/remote-instance-internal";

/**
 * Onboarding. The `onboard` role reads repositories and moves them, so the
 * runtime needs the discovery-run vocabulary, the evidence submission shape it
 * is allowed to send (deliberately WITHOUT `collectedBy`, which Core stamps),
 * and the relocation tool names.
 */
export {
  DiscoveryDepthSchema,
  DiscoveryRunBoundsSchema,
  DiscoveryInventoryItemSchema,
  DiscoveryEvidenceFactsSchema,
  DiscoveryEvidenceSubmissionSchema,
  EnrichmentProgressInputSchema,
  REPOSITORY_RELOCATE_REPORT_TOOL,
  REPOSITORY_RELOCATE_STATUS_TOOL,
} from "@konteks/backstage-plugin-common";
export type {
  DiscoveryRunBounds,
  DiscoveryInventoryItem,
  DiscoveryEvidenceFacts,
  DiscoveryEvidenceSubmission,
  EnrichmentProgressInput,
  RepositoryRelocateReportInput,
  CatalogLearningEvidence,
  CatalogLearningEvidenceKind,
} from "@konteks/backstage-plugin-common";

/**
 * The native preview channel (`preview:<sessionId>`): its chunk shapes, the
 * capability a connector advertises when it can serve previews, the caps and
 * the header and path forwarding policy. The connector enforces the same rules as the
 * relay, on its own hop, rather than trusting the relay did.
 */
export {
  PreviewToRuntimeChunkSchema,
  REMOTE_PREVIEW_CAPABILITY,
  advertisesPreview,
  PREVIEW_LIMITS,
  validatePreviewHeaders,
  sanitizePreviewHeaders,
  validatePreviewPath,
  rewritePreviewLocation,
  // D46: the previewed app's own cookies and Authorization.
  REMOTE_PREVIEW_APP_CREDENTIALS_CAPABILITY,
  REMOTE_PREVIEW_APP_CREDENTIALS_MIN_CORE_CONTRACT_VERSION,
  previewAppSetCookies,
} from "@konteks/backstage-plugin-common/remote-instance-internal";
export type {
  PreviewToRuntimeChunk,
  PreviewToCoreChunk,
} from "@konteks/backstage-plugin-common/remote-instance-internal";

/**
 * The runtime view: the `direct` work kind a person's own chat on this
 * computer arrives as, the slash commands each agent announced here, the real
 * state of every supported agent, and the connector commands manifest shipped
 * with the release.
 */
export {
  isDirectWorkKind,
  AvailableCommandListSchema,
  normalizeAvailableCommands,
  SupportedAgentEntrySchema,
  SupportedAgentListSchema,
  ConnectorCommandsManifestSchema,
  connectorCommandsFor,
} from "@konteks/backstage-plugin-common";
export type {
  AvailableCommand,
  RawAvailableCommand,
  SupportedAgentState,
  SupportedAgentEntry,
  ConnectorCommandsManifest,
} from "@konteks/backstage-plugin-common";

// Unfinished workspace recovery data is distinct from accepted delivery output.
export { RemoteWorkspaceCheckpointSchema, computeRemoteWorkspaceCheckpointDigest, REMOTE_WORKSPACE_CHECKPOINT_LIMITS } from "@konteks/backstage-plugin-common/remote-instance-internal";
export type { RemoteWorkspaceCheckpoint } from "@konteks/backstage-plugin-common/remote-instance-internal";

export { RemoteWorkspaceBeginRequestSchema, RemoteWorkspaceSealRequestSchema, RemoteWorkspaceAcknowledgeRequestSchema } from "@konteks/backstage-plugin-common/remote-instance-internal";

export { RemoteWorkspaceRecoveryReferenceSchema, REMOTE_WORKSPACE_CHECKPOINT_CAPABILITY, REMOTE_WORKSPACE_CHECKPOINT_MIN_CORE_CONTRACT_VERSION, type RemoteWorkspaceRecoveryReference } from "@konteks/backstage-plugin-common/remote-instance-internal";
export { RemoteWorkspaceKeptAsideRequestSchema, REMOTE_WORKSPACE_KEPT_ASIDE_MIN_CORE_CONTRACT_VERSION, type RemoteWorkspaceKeptAsideRequest } from "@konteks/backstage-plugin-common/remote-instance-internal";

export { RemoteWorkspaceAnyCheckpointSchema, RemoteWorkspaceCheckpointV2Schema, RemoteWorkspaceAnySealRequestSchema,
  RemoteWorkspaceChunkSchema, RemoteWorkspaceChunkWriteRequestSchema, RemoteWorkspaceChunkReadRequestSchema,
  REMOTE_WORKSPACE_CHUNK_LIMITS, REMOTE_WORKSPACE_CHUNK_CAPABILITY, REMOTE_WORKSPACE_CHUNK_MIN_CORE_CONTRACT_VERSION,
  type RemoteWorkspaceCheckpointV2, type RemoteWorkspaceAnyCheckpoint } from "@konteks/backstage-plugin-common/remote-instance-internal";

export { REMOTE_WORKSPACE_POLICY_INVALID_MIN_CORE_CONTRACT_VERSION, REMOTE_MODEL_UNAVAILABLE_MIN_CORE_CONTRACT_VERSION, REMOTE_ROUTE_UNAVAILABLE_MIN_CORE_CONTRACT_VERSION, REMOTE_PROVIDER_UNAVAILABLE_MIN_CORE_CONTRACT_VERSION } from "@konteks/backstage-plugin-common/remote-instance-internal";
export { AcpRouteUnavailableSchema, type AcpRouteUnavailable } from "@konteks/backstage-plugin-common/remote-instance-internal";

export { EngineeringMemoryApplicationSchema, EngineeringMemorySnapshotRefSchema, EngineeringMemoryObservationSchema, memoryObservationMatches } from "@konteks/backstage-plugin-common";
export type { EngineeringMemoryApplication, EngineeringMemorySnapshotRef, EngineeringMemoryObservation } from "@konteks/backstage-plugin-common";
export { RemoteAssignmentMemoryReadRequestSchema, RemoteAssignmentMemoryReadResultSchema } from "@konteks/backstage-plugin-common/remote-instance-internal";
export type { RemoteAssignmentMemoryReadRequest, RemoteAssignmentMemoryReadResult } from "@konteks/backstage-plugin-common/remote-instance-internal";
