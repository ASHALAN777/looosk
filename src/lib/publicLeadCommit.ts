import type { Activity, Contact, Deal, WorkspaceBackupSnapshot } from '../types/crm';

export interface LeadSubmissionVerificationTarget {
  submissionId: string;
  contactId: string;
  normalizedEmail: string;
  dealId?: string;
  activityId?: string;
}

export interface LeadReadBackVerificationResult {
  verified: boolean;
  reason?: string;
}

export function buildLeadSubmissionMarker(submissionId: string): string {
  return `[lead_submission:${submissionId}]`;
}

export function hasLeadSubmissionMarker(
  records: {
    contacts: Array<Pick<Contact, 'notes' | 'email' | 'id'>>;
    deals: Array<Pick<Deal, 'notes' | 'id' | 'contactId'>>;
    activities: Array<Pick<Activity, 'body' | 'id' | 'contactId' | 'dealId'>>;
  },
  submissionId: string
): {
  existingContactId?: string;
  existingDealId?: string;
  existingActivityId?: string;
} {
  const marker = buildLeadSubmissionMarker(submissionId);
  const contact = records.contacts.find((c) => (c.notes || '').includes(marker));
  const deal = records.deals.find((d) => (d.notes || '').includes(marker));
  const activity = records.activities.find((a) => (a.body || '').includes(marker));
  return {
    existingContactId: contact?.id,
    existingDealId: deal?.id,
    existingActivityId: activity?.id,
  };
}

/**
 * Verifies after a BYOS flush + fresh loadWorkspace() read-back that the
 * persisted workspace snapshot actually contains the expected Contact, Deal,
 * and Activity records with valid cross-references.
 */
export function verifyByosReadBackForLead(
  snapshot: WorkspaceBackupSnapshot | null | undefined,
  target: LeadSubmissionVerificationTarget
): LeadReadBackVerificationResult {
  if (!snapshot) {
    return { verified: false, reason: 'BYOS read-back returned an empty workspace snapshot.' };
  }

  const contacts = Array.isArray(snapshot.contacts) ? snapshot.contacts : [];
  const deals = Array.isArray(snapshot.deals) ? snapshot.deals : [];
  const activities = Array.isArray(snapshot.activities) ? snapshot.activities : [];

  const matchedContact = contacts.find((c) => c.id === target.contactId);
  if (!matchedContact) {
    return {
      verified: false,
      reason: `BYOS read-back could not find contact "${target.contactId}".`,
    };
  }
  if (
    target.normalizedEmail &&
    (matchedContact.email || '').trim().toLowerCase() !== target.normalizedEmail
  ) {
    return {
      verified: false,
      reason: 'BYOS read-back contact email did not match submitted lead.',
    };
  }

  if (target.dealId) {
    const matchedDeal = deals.find((d) => d.id === target.dealId);
    if (!matchedDeal) {
      return {
        verified: false,
        reason: `BYOS read-back could not find deal "${target.dealId}".`,
      };
    }
    if (matchedDeal.contactId !== target.contactId) {
      return {
        verified: false,
        reason: 'BYOS read-back deal was not linked to the verified contact.',
      };
    }
  }

  if (target.activityId) {
    const matchedActivity = activities.find((a) => a.id === target.activityId);
    if (!matchedActivity) {
      return {
        verified: false,
        reason: `BYOS read-back could not find follow-up activity "${target.activityId}".`,
      };
    }
    if (matchedActivity.contactId !== target.contactId) {
      return {
        verified: false,
        reason: 'BYOS read-back activity was not linked to the verified contact.',
      };
    }
  }

  return { verified: true };
}
