# CRM Security Specification & Payload TDD

## 1. Data Invariants
1. **Workspace Ownership**: A user may only read, create, update, or delete `/workspaces/{workspaceId}` and its subcollections (`companies`, `contacts`, `deals`, `activities`, `campaigns`, `teamMembers`) if `request.auth != null`, `request.auth.token.email_verified == true`, `workspaceId == request.auth.uid`, and the document's `ownerId == request.auth.uid`.
2. **Master Gate Sync**: Every subcollection document (`get`, `create`, `update`, `delete`) verifies parent workspace ownership via `get(/databases/$(database)/documents/workspaces/$(workspaceId)).data.ownerId == request.auth.uid`.
3. **List Query Enforcement**: Every `allow list` rule explicitly enforces `resource.data.ownerId == request.auth.uid` without `get()`/`exists()` calls.
4. **Immutable Ownership & Temporal Integrity**: `ownerId` and `createdAt` cannot change on update; `createdAt == request.time` on create; `updatedAt == request.time` on create and update.
5. **Strict Schema & Bounds**: Every create validates `hasAll` and `hasOnly` keys; every update specifies `affectedKeys().hasOnly(...)` action branches; all string fields enforce `.size() <= MAX`; `tags` array enforces `.size() <= 10`.
6. **Terminal State Locking**: Once a `Deal` reaches `status == 'Won'` or `'Lost'`, or an `Activity` reaches `status == 'Completed'`, subsequent updates are rejected to preserve sales audit integrity.

## 2. The "Dirty Dozen" Attack Payloads (All Must Return PERMISSION_DENIED)
1. **Unauthenticated Read/Write**: Read `/workspaces/userA/contacts/c1` with `auth == null`.
2. **Unverified Email Spoof**: Write `/workspaces/userA/contacts/c1` with `auth.uid == 'userA'` and `email_verified: false`.
3. **Cross-Tenant Access**: Read or list `/workspaces/userA/deals` signed in as `userB`.
4. **Identity Spoofing on Create**: Create `/workspaces/userA/contacts/c1` as `userA` with `ownerId: 'userB'`.
5. **Shadow / Ghost Field Injection**: Create or update a `Contact` adding `"isVerified": true` or `"adminOverride": true`.
6. **ID Poisoning (Oversized / Invalid Path ID)**: Create `/workspaces/userA/companies/bad$id..123` or 200-char ID.
7. **Timestamp Forgery**: Create a `Deal` with `createdAt: "2020-01-01T00:00:00Z"` instead of `request.time`.
8. **Immutable Field Mutation**: Update a `Company` trying to modify `ownerId` or `createdAt`.
9. **Value / Type Poisoning**: Update `Deal.value` to `"one million"` (string) or `Contact.leadScore` to `9999`.
10. **Array Exhaustion Attack**: Create a `Contact` with 25 items in `tags` (exceeds `size() <= 10`).
11. **Terminal State Mutation**: Update a `Deal` whose existing `status` is `'Won'` back to `'Open'`, or edit a `'Completed'` activity.
12. **Resource Exhaustion (1MB String)**: Write a `notes` or `body` string exceeding its bounded character limit (`> 4000` chars).
