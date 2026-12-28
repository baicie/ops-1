export function errorKeyForCode(code: string | null) {
  switch (code) {
    case 'INVESTIGATION_LIMIT_INVALID': return 'investigations.error.investigationLimitInvalid' as const;
    case 'INVESTIGATION_IDEMPOTENCY_KEY_INVALID': return 'investigations.error.investigationIdempotencyKeyInvalid' as const;
    case 'MODEL_PROVIDER_NOT_CONFIGURED': return 'investigations.error.modelProviderNotConfigured' as const;
    case 'INVESTIGATION_NOT_RUNNING': return 'investigations.error.investigationNotRunning' as const;
    case 'INVESTIGATION_ALREADY_CANCELLED': return 'investigations.error.investigationAlreadyCancelled' as const;
    case 'INVESTIGATION_ALREADY_REVIEWED': return 'investigations.error.investigationAlreadyReviewed' as const;
    case 'INVESTIGATION_NOT_FINISHED': return 'investigations.error.investigationNotFinished' as const;
    case 'INVESTIGATION_REVIEW_DECISION_INVALID': return 'investigations.error.investigationReviewDecisionInvalid' as const;
    case 'INVESTIGATION_REVIEW_NOTE_INVALID': return 'investigations.error.investigationReviewNoteInvalid' as const;
    case 'INCIDENT_NOT_FOUND': return 'investigations.error.incidentNotFound' as const;
    case 'NETWORK': return 'investigations.error.network' as const;
    case 'FORBIDDEN': return 'investigations.error.FORBIDDEN' as const;
    case null: return 'investigations.error.none' as const;
    default: return 'investigations.error.unknown' as const;
  }
}
