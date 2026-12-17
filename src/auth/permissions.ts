/**
 * RBAC registry — single source of truth for permissions and role mappings.
 *
 * Design:
 *   - Each HTTP action declares the EXACT permission(s) it requires
 *     (e.g. `customer.read.all`, `emailsender.provider.create.single`). The endpoint,
 *     not the role, determines what is needed.
 *   - Role → Permission mappings are stored in the `role_mappings` table (database).
 *     The auth middleware loads these mappings at startup and expands a user's
 *     roles into a flat `Set<Permission>` once per request.
 *   - The RBAC middleware evaluates the array with **OR** semantics by default
 *     (any-of). Use `rbacHandler.all([...])` for AND semantics.
 *   - Roles marked with `is_admin=true` in the database grant ALL permissions
 *     (super-user wildcard).
 *   - API keys marked with `is_system=true` bypass all permission checks
 *     and set the actor to "system" for audit fields.
 *
 * Three pseudo-permissions exist as sentinels handled directly by the middleware
 * (they are NOT stored in `role_mappings`):
 *
 *   - `Permission.PUBLIC`             → endpoint reachable without a JWT.
 *   - `Permission.AUTHENTICATED_USER` → any caller with a valid identity
 *                                       passes, regardless of roles.
 *   - `Permission.AUTHENTICATED_ADMIN`→ only callers with `isAdmin === true`
 *                                       pass. Use for high-risk non-CRUD
 *                                       operations (e.g. admin change-password).
 */

export const Permission = {
  // --- Sentinels (not mapped to any role; handled by rbac middleware) ---
  /** Endpoint reachable anonymously — no user context required. */
  PUBLIC: "_public",
  /** Any caller whose identity has been authenticated, regardless of roles. */
  AUTHENTICATED_USER: "_authenticated_user",
  /** Only callers with `isAdmin === true` pass. Use for high-risk non-CRUD admin-only operations. */
  AUTHENTICATED_ADMIN: "_authenticated_admin",

  // --- Core / non-entity namespaces ---
  // Modules service-registry (not entity CRUD — populated by NATS registration).
  MODULES_READ_ALL: "modules.read.all",
  MODULES_READ_SINGLE: "modules.read.single",
  MODULES_UPDATE_SINGLE: "modules.update.single",
  MODULES_DELETE_SINGLE: "modules.delete.single",
  // Module config_entry sub-entity (core concept shared by every module).
  // Scope `modules.config` — per-module config object → single cardinality.
  MODULES_CONFIG_READ_SINGLE: "modules.config.read.single",
  MODULES_CONFIG_UPDATE_SINGLE: "modules.config.update.single",

  // --- Entity permission sets ---
  // Grammar: {scope}.{action}.{cardinality}
  //   scope       = entity path segment, snake_case SINGULAR (the object granted
  //                 on, never the collection). Microservice entities are
  //                 module-prefixed: {module}.{entity}.
  //   ROPs (read) = read.single | read.all | read.audit | export (no qualifier)
  //   WOPs (write)= create|update|delete|restore|duplicate . single|bulk
  // Every CRUD entity owns the canonical 14-permission set — permissions exist
  // in the registry even when no endpoint uses them yet (admin-gating is a
  // temporary enforcement posture, not a reason to skip the permission).
  // Const names are mechanical: CONST = string.toUpperCase().replaceAll(".", "_").

  // --- auth_event (audit log entity) ---
  AUTH_EVENT_READ_ALL: "auth_event.read.all",
  AUTH_EVENT_READ_SINGLE: "auth_event.read.single",
  AUTH_EVENT_READ_AUDIT: "auth_event.read.audit",
  AUTH_EVENT_EXPORT: "auth_event.export",
  AUTH_EVENT_CREATE_SINGLE: "auth_event.create.single",
  AUTH_EVENT_CREATE_BULK: "auth_event.create.bulk",
  AUTH_EVENT_UPDATE_SINGLE: "auth_event.update.single",
  AUTH_EVENT_UPDATE_BULK: "auth_event.update.bulk",
  AUTH_EVENT_DELETE_SINGLE: "auth_event.delete.single",
  AUTH_EVENT_DELETE_BULK: "auth_event.delete.bulk",
  AUTH_EVENT_RESTORE_SINGLE: "auth_event.restore.single",
  AUTH_EVENT_RESTORE_BULK: "auth_event.restore.bulk",
  AUTH_EVENT_DUPLICATE_SINGLE: "auth_event.duplicate.single",
  AUTH_EVENT_DUPLICATE_BULK: "auth_event.duplicate.bulk",

  // --- client_registry (service-identity allowlist — source='manual' rows are admin-managed) ---
  CLIENT_REGISTRY_READ_ALL: "client_registry.read.all",
  CLIENT_REGISTRY_READ_SINGLE: "client_registry.read.single",
  CLIENT_REGISTRY_READ_AUDIT: "client_registry.read.audit",
  CLIENT_REGISTRY_EXPORT: "client_registry.export",
  CLIENT_REGISTRY_CREATE_SINGLE: "client_registry.create.single",
  CLIENT_REGISTRY_CREATE_BULK: "client_registry.create.bulk",
  CLIENT_REGISTRY_UPDATE_SINGLE: "client_registry.update.single",
  CLIENT_REGISTRY_UPDATE_BULK: "client_registry.update.bulk",
  CLIENT_REGISTRY_DELETE_SINGLE: "client_registry.delete.single",
  CLIENT_REGISTRY_DELETE_BULK: "client_registry.delete.bulk",
  CLIENT_REGISTRY_RESTORE_SINGLE: "client_registry.restore.single",
  CLIENT_REGISTRY_RESTORE_BULK: "client_registry.restore.bulk",
  CLIENT_REGISTRY_DUPLICATE_SINGLE: "client_registry.duplicate.single",
  CLIENT_REGISTRY_DUPLICATE_BULK: "client_registry.duplicate.bulk",

  // --- customer ---
  CUSTOMER_READ_ALL: "customer.read.all",
  CUSTOMER_READ_SINGLE: "customer.read.single",
  CUSTOMER_READ_AUDIT: "customer.read.audit",
  CUSTOMER_EXPORT: "customer.export",
  CUSTOMER_CREATE_SINGLE: "customer.create.single",
  CUSTOMER_CREATE_BULK: "customer.create.bulk",
  CUSTOMER_UPDATE_SINGLE: "customer.update.single",
  CUSTOMER_UPDATE_BULK: "customer.update.bulk",
  CUSTOMER_DELETE_SINGLE: "customer.delete.single",
  CUSTOMER_DELETE_BULK: "customer.delete.bulk",
  CUSTOMER_RESTORE_SINGLE: "customer.restore.single",
  CUSTOMER_RESTORE_BULK: "customer.restore.bulk",
  CUSTOMER_DUPLICATE_SINGLE: "customer.duplicate.single",
  CUSTOMER_DUPLICATE_BULK: "customer.duplicate.bulk",
  CUSTOMER_ANONYMIZE_SINGLE: "customer.anonymize.single",
  CUSTOMER_PURGE_SINGLE: "customer.purge.single",

  // --- crm.customer_type (dictionary) ---
  CRM_CUSTOMER_TYPE_READ_ALL: "crm.customer_type.read.all",
  CRM_CUSTOMER_TYPE_READ_SINGLE: "crm.customer_type.read.single",
  CRM_CUSTOMER_TYPE_READ_AUDIT: "crm.customer_type.read.audit",
  CRM_CUSTOMER_TYPE_EXPORT: "crm.customer_type.export",
  CRM_CUSTOMER_TYPE_CREATE_SINGLE: "crm.customer_type.create.single",
  CRM_CUSTOMER_TYPE_CREATE_BULK: "crm.customer_type.create.bulk",
  CRM_CUSTOMER_TYPE_UPDATE_SINGLE: "crm.customer_type.update.single",
  CRM_CUSTOMER_TYPE_UPDATE_BULK: "crm.customer_type.update.bulk",
  CRM_CUSTOMER_TYPE_DELETE_SINGLE: "crm.customer_type.delete.single",
  CRM_CUSTOMER_TYPE_DELETE_BULK: "crm.customer_type.delete.bulk",
  CRM_CUSTOMER_TYPE_RESTORE_SINGLE: "crm.customer_type.restore.single",
  CRM_CUSTOMER_TYPE_RESTORE_BULK: "crm.customer_type.restore.bulk",
  CRM_CUSTOMER_TYPE_DUPLICATE_SINGLE: "crm.customer_type.duplicate.single",
  CRM_CUSTOMER_TYPE_DUPLICATE_BULK: "crm.customer_type.duplicate.bulk",

  // --- crm.company_dimension (dictionary) ---
  CRM_COMPANY_DIMENSION_READ_ALL: "crm.company_dimension.read.all",
  CRM_COMPANY_DIMENSION_READ_SINGLE: "crm.company_dimension.read.single",
  CRM_COMPANY_DIMENSION_READ_AUDIT: "crm.company_dimension.read.audit",
  CRM_COMPANY_DIMENSION_EXPORT: "crm.company_dimension.export",
  CRM_COMPANY_DIMENSION_CREATE_SINGLE: "crm.company_dimension.create.single",
  CRM_COMPANY_DIMENSION_CREATE_BULK: "crm.company_dimension.create.bulk",
  CRM_COMPANY_DIMENSION_UPDATE_SINGLE: "crm.company_dimension.update.single",
  CRM_COMPANY_DIMENSION_UPDATE_BULK: "crm.company_dimension.update.bulk",
  CRM_COMPANY_DIMENSION_DELETE_SINGLE: "crm.company_dimension.delete.single",
  CRM_COMPANY_DIMENSION_DELETE_BULK: "crm.company_dimension.delete.bulk",
  CRM_COMPANY_DIMENSION_RESTORE_SINGLE: "crm.company_dimension.restore.single",
  CRM_COMPANY_DIMENSION_RESTORE_BULK: "crm.company_dimension.restore.bulk",
  CRM_COMPANY_DIMENSION_DUPLICATE_SINGLE: "crm.company_dimension.duplicate.single",
  CRM_COMPANY_DIMENSION_DUPLICATE_BULK: "crm.company_dimension.duplicate.bulk",

  // --- crm.legal_form (ISO 20275 dictionary) ---
  CRM_LEGAL_FORM_READ_ALL: "crm.legal_form.read.all",
  CRM_LEGAL_FORM_READ_SINGLE: "crm.legal_form.read.single",
  CRM_LEGAL_FORM_READ_AUDIT: "crm.legal_form.read.audit",
  CRM_LEGAL_FORM_EXPORT: "crm.legal_form.export",
  CRM_LEGAL_FORM_CREATE_SINGLE: "crm.legal_form.create.single",
  CRM_LEGAL_FORM_CREATE_BULK: "crm.legal_form.create.bulk",
  CRM_LEGAL_FORM_UPDATE_SINGLE: "crm.legal_form.update.single",
  CRM_LEGAL_FORM_UPDATE_BULK: "crm.legal_form.update.bulk",
  CRM_LEGAL_FORM_DELETE_SINGLE: "crm.legal_form.delete.single",
  CRM_LEGAL_FORM_DELETE_BULK: "crm.legal_form.delete.bulk",
  CRM_LEGAL_FORM_RESTORE_SINGLE: "crm.legal_form.restore.single",
  CRM_LEGAL_FORM_RESTORE_BULK: "crm.legal_form.restore.bulk",
  CRM_LEGAL_FORM_DUPLICATE_SINGLE: "crm.legal_form.duplicate.single",
  CRM_LEGAL_FORM_DUPLICATE_BULK: "crm.legal_form.duplicate.bulk",

  // --- crm.local_address_type (dictionary) ---
  CRM_LOCAL_ADDRESS_TYPE_READ_ALL: "crm.local_address_type.read.all",
  CRM_LOCAL_ADDRESS_TYPE_READ_SINGLE: "crm.local_address_type.read.single",
  CRM_LOCAL_ADDRESS_TYPE_READ_AUDIT: "crm.local_address_type.read.audit",
  CRM_LOCAL_ADDRESS_TYPE_EXPORT: "crm.local_address_type.export",
  CRM_LOCAL_ADDRESS_TYPE_CREATE_SINGLE: "crm.local_address_type.create.single",
  CRM_LOCAL_ADDRESS_TYPE_CREATE_BULK: "crm.local_address_type.create.bulk",
  CRM_LOCAL_ADDRESS_TYPE_UPDATE_SINGLE: "crm.local_address_type.update.single",
  CRM_LOCAL_ADDRESS_TYPE_UPDATE_BULK: "crm.local_address_type.update.bulk",
  CRM_LOCAL_ADDRESS_TYPE_DELETE_SINGLE: "crm.local_address_type.delete.single",
  CRM_LOCAL_ADDRESS_TYPE_DELETE_BULK: "crm.local_address_type.delete.bulk",
  CRM_LOCAL_ADDRESS_TYPE_RESTORE_SINGLE: "crm.local_address_type.restore.single",
  CRM_LOCAL_ADDRESS_TYPE_RESTORE_BULK: "crm.local_address_type.restore.bulk",
  CRM_LOCAL_ADDRESS_TYPE_DUPLICATE_SINGLE: "crm.local_address_type.duplicate.single",
  CRM_LOCAL_ADDRESS_TYPE_DUPLICATE_BULK: "crm.local_address_type.duplicate.bulk",

  // --- crm.qualification (dictionary) ---
  CRM_QUALIFICATION_READ_ALL: "crm.qualification.read.all",
  CRM_QUALIFICATION_READ_SINGLE: "crm.qualification.read.single",
  CRM_QUALIFICATION_READ_AUDIT: "crm.qualification.read.audit",
  CRM_QUALIFICATION_EXPORT: "crm.qualification.export",
  CRM_QUALIFICATION_CREATE_SINGLE: "crm.qualification.create.single",
  CRM_QUALIFICATION_CREATE_BULK: "crm.qualification.create.bulk",
  CRM_QUALIFICATION_UPDATE_SINGLE: "crm.qualification.update.single",
  CRM_QUALIFICATION_UPDATE_BULK: "crm.qualification.update.bulk",
  CRM_QUALIFICATION_DELETE_SINGLE: "crm.qualification.delete.single",
  CRM_QUALIFICATION_DELETE_BULK: "crm.qualification.delete.bulk",
  CRM_QUALIFICATION_RESTORE_SINGLE: "crm.qualification.restore.single",
  CRM_QUALIFICATION_RESTORE_BULK: "crm.qualification.restore.bulk",
  CRM_QUALIFICATION_DUPLICATE_SINGLE: "crm.qualification.duplicate.single",
  CRM_QUALIFICATION_DUPLICATE_BULK: "crm.qualification.duplicate.bulk",

  // --- crm.marketing_qualification (dictionary) ---
  CRM_MARKETING_QUALIFICATION_READ_ALL: "crm.marketing_qualification.read.all",
  CRM_MARKETING_QUALIFICATION_READ_SINGLE: "crm.marketing_qualification.read.single",
  CRM_MARKETING_QUALIFICATION_READ_AUDIT: "crm.marketing_qualification.read.audit",
  CRM_MARKETING_QUALIFICATION_EXPORT: "crm.marketing_qualification.export",
  CRM_MARKETING_QUALIFICATION_CREATE_SINGLE: "crm.marketing_qualification.create.single",
  CRM_MARKETING_QUALIFICATION_CREATE_BULK: "crm.marketing_qualification.create.bulk",
  CRM_MARKETING_QUALIFICATION_UPDATE_SINGLE: "crm.marketing_qualification.update.single",
  CRM_MARKETING_QUALIFICATION_UPDATE_BULK: "crm.marketing_qualification.update.bulk",
  CRM_MARKETING_QUALIFICATION_DELETE_SINGLE: "crm.marketing_qualification.delete.single",
  CRM_MARKETING_QUALIFICATION_DELETE_BULK: "crm.marketing_qualification.delete.bulk",
  CRM_MARKETING_QUALIFICATION_RESTORE_SINGLE: "crm.marketing_qualification.restore.single",
  CRM_MARKETING_QUALIFICATION_RESTORE_BULK: "crm.marketing_qualification.restore.bulk",
  CRM_MARKETING_QUALIFICATION_DUPLICATE_SINGLE: "crm.marketing_qualification.duplicate.single",
  CRM_MARKETING_QUALIFICATION_DUPLICATE_BULK: "crm.marketing_qualification.duplicate.bulk",

  // --- crm.contact_type (dictionary) ---
  CRM_CONTACT_TYPE_READ_ALL: "crm.contact_type.read.all",
  CRM_CONTACT_TYPE_READ_SINGLE: "crm.contact_type.read.single",
  CRM_CONTACT_TYPE_READ_AUDIT: "crm.contact_type.read.audit",
  CRM_CONTACT_TYPE_EXPORT: "crm.contact_type.export",
  CRM_CONTACT_TYPE_CREATE_SINGLE: "crm.contact_type.create.single",
  CRM_CONTACT_TYPE_CREATE_BULK: "crm.contact_type.create.bulk",
  CRM_CONTACT_TYPE_UPDATE_SINGLE: "crm.contact_type.update.single",
  CRM_CONTACT_TYPE_UPDATE_BULK: "crm.contact_type.update.bulk",
  CRM_CONTACT_TYPE_DELETE_SINGLE: "crm.contact_type.delete.single",
  CRM_CONTACT_TYPE_DELETE_BULK: "crm.contact_type.delete.bulk",
  CRM_CONTACT_TYPE_RESTORE_SINGLE: "crm.contact_type.restore.single",
  CRM_CONTACT_TYPE_RESTORE_BULK: "crm.contact_type.restore.bulk",
  CRM_CONTACT_TYPE_DUPLICATE_SINGLE: "crm.contact_type.duplicate.single",
  CRM_CONTACT_TYPE_DUPLICATE_BULK: "crm.contact_type.duplicate.bulk",

  // --- crm.account_kind (dictionary) ---
  CRM_ACCOUNT_KIND_READ_ALL: "crm.account_kind.read.all",
  CRM_ACCOUNT_KIND_READ_SINGLE: "crm.account_kind.read.single",
  CRM_ACCOUNT_KIND_READ_AUDIT: "crm.account_kind.read.audit",
  CRM_ACCOUNT_KIND_EXPORT: "crm.account_kind.export",
  CRM_ACCOUNT_KIND_CREATE_SINGLE: "crm.account_kind.create.single",
  CRM_ACCOUNT_KIND_CREATE_BULK: "crm.account_kind.create.bulk",
  CRM_ACCOUNT_KIND_UPDATE_SINGLE: "crm.account_kind.update.single",
  CRM_ACCOUNT_KIND_UPDATE_BULK: "crm.account_kind.update.bulk",
  CRM_ACCOUNT_KIND_DELETE_SINGLE: "crm.account_kind.delete.single",
  CRM_ACCOUNT_KIND_DELETE_BULK: "crm.account_kind.delete.bulk",
  CRM_ACCOUNT_KIND_RESTORE_SINGLE: "crm.account_kind.restore.single",
  CRM_ACCOUNT_KIND_RESTORE_BULK: "crm.account_kind.restore.bulk",
  CRM_ACCOUNT_KIND_DUPLICATE_SINGLE: "crm.account_kind.duplicate.single",
  CRM_ACCOUNT_KIND_DUPLICATE_BULK: "crm.account_kind.duplicate.bulk",

  // --- crm.customer_link_type (dictionary) ---
  CRM_CUSTOMER_LINK_TYPE_READ_ALL: "crm.customer_link_type.read.all",
  CRM_CUSTOMER_LINK_TYPE_READ_SINGLE: "crm.customer_link_type.read.single",
  CRM_CUSTOMER_LINK_TYPE_READ_AUDIT: "crm.customer_link_type.read.audit",
  CRM_CUSTOMER_LINK_TYPE_EXPORT: "crm.customer_link_type.export",
  CRM_CUSTOMER_LINK_TYPE_CREATE_SINGLE: "crm.customer_link_type.create.single",
  CRM_CUSTOMER_LINK_TYPE_CREATE_BULK: "crm.customer_link_type.create.bulk",
  CRM_CUSTOMER_LINK_TYPE_UPDATE_SINGLE: "crm.customer_link_type.update.single",
  CRM_CUSTOMER_LINK_TYPE_UPDATE_BULK: "crm.customer_link_type.update.bulk",
  CRM_CUSTOMER_LINK_TYPE_DELETE_SINGLE: "crm.customer_link_type.delete.single",
  CRM_CUSTOMER_LINK_TYPE_DELETE_BULK: "crm.customer_link_type.delete.bulk",
  CRM_CUSTOMER_LINK_TYPE_RESTORE_SINGLE: "crm.customer_link_type.restore.single",
  CRM_CUSTOMER_LINK_TYPE_RESTORE_BULK: "crm.customer_link_type.restore.bulk",
  CRM_CUSTOMER_LINK_TYPE_DUPLICATE_SINGLE: "crm.customer_link_type.duplicate.single",
  CRM_CUSTOMER_LINK_TYPE_DUPLICATE_BULK: "crm.customer_link_type.duplicate.bulk",

  // --- crm.consent_type (dictionary) ---
  CRM_CONSENT_TYPE_READ_ALL: "crm.consent_type.read.all",
  CRM_CONSENT_TYPE_READ_SINGLE: "crm.consent_type.read.single",
  CRM_CONSENT_TYPE_READ_AUDIT: "crm.consent_type.read.audit",
  CRM_CONSENT_TYPE_EXPORT: "crm.consent_type.export",
  CRM_CONSENT_TYPE_CREATE_SINGLE: "crm.consent_type.create.single",
  CRM_CONSENT_TYPE_CREATE_BULK: "crm.consent_type.create.bulk",
  CRM_CONSENT_TYPE_UPDATE_SINGLE: "crm.consent_type.update.single",
  CRM_CONSENT_TYPE_UPDATE_BULK: "crm.consent_type.update.bulk",
  CRM_CONSENT_TYPE_DELETE_SINGLE: "crm.consent_type.delete.single",
  CRM_CONSENT_TYPE_DELETE_BULK: "crm.consent_type.delete.bulk",
  CRM_CONSENT_TYPE_RESTORE_SINGLE: "crm.consent_type.restore.single",
  CRM_CONSENT_TYPE_RESTORE_BULK: "crm.consent_type.restore.bulk",
  CRM_CONSENT_TYPE_DUPLICATE_SINGLE: "crm.consent_type.duplicate.single",
  CRM_CONSENT_TYPE_DUPLICATE_BULK: "crm.consent_type.duplicate.bulk",

  // --- crm.local_address ---
  CRM_LOCAL_ADDRESS_READ_ALL: "crm.local_address.read.all",
  CRM_LOCAL_ADDRESS_READ_SINGLE: "crm.local_address.read.single",
  CRM_LOCAL_ADDRESS_READ_AUDIT: "crm.local_address.read.audit",
  CRM_LOCAL_ADDRESS_EXPORT: "crm.local_address.export",
  CRM_LOCAL_ADDRESS_CREATE_SINGLE: "crm.local_address.create.single",
  CRM_LOCAL_ADDRESS_CREATE_BULK: "crm.local_address.create.bulk",
  CRM_LOCAL_ADDRESS_UPDATE_SINGLE: "crm.local_address.update.single",
  CRM_LOCAL_ADDRESS_UPDATE_BULK: "crm.local_address.update.bulk",
  CRM_LOCAL_ADDRESS_DELETE_SINGLE: "crm.local_address.delete.single",
  CRM_LOCAL_ADDRESS_DELETE_BULK: "crm.local_address.delete.bulk",
  CRM_LOCAL_ADDRESS_RESTORE_SINGLE: "crm.local_address.restore.single",
  CRM_LOCAL_ADDRESS_RESTORE_BULK: "crm.local_address.restore.bulk",
  CRM_LOCAL_ADDRESS_DUPLICATE_SINGLE: "crm.local_address.duplicate.single",
  CRM_LOCAL_ADDRESS_DUPLICATE_BULK: "crm.local_address.duplicate.bulk",

  // --- crm.customer_account ---
  CRM_CUSTOMER_ACCOUNT_READ_ALL: "crm.customer_account.read.all",
  CRM_CUSTOMER_ACCOUNT_READ_SINGLE: "crm.customer_account.read.single",
  CRM_CUSTOMER_ACCOUNT_READ_AUDIT: "crm.customer_account.read.audit",
  CRM_CUSTOMER_ACCOUNT_EXPORT: "crm.customer_account.export",
  CRM_CUSTOMER_ACCOUNT_CREATE_SINGLE: "crm.customer_account.create.single",
  CRM_CUSTOMER_ACCOUNT_CREATE_BULK: "crm.customer_account.create.bulk",
  CRM_CUSTOMER_ACCOUNT_UPDATE_SINGLE: "crm.customer_account.update.single",
  CRM_CUSTOMER_ACCOUNT_UPDATE_BULK: "crm.customer_account.update.bulk",
  CRM_CUSTOMER_ACCOUNT_DELETE_SINGLE: "crm.customer_account.delete.single",
  CRM_CUSTOMER_ACCOUNT_DELETE_BULK: "crm.customer_account.delete.bulk",
  CRM_CUSTOMER_ACCOUNT_RESTORE_SINGLE: "crm.customer_account.restore.single",
  CRM_CUSTOMER_ACCOUNT_RESTORE_BULK: "crm.customer_account.restore.bulk",
  CRM_CUSTOMER_ACCOUNT_DUPLICATE_SINGLE: "crm.customer_account.duplicate.single",
  CRM_CUSTOMER_ACCOUNT_DUPLICATE_BULK: "crm.customer_account.duplicate.bulk",

  // --- crm.customer_contact ---
  CRM_CUSTOMER_CONTACT_READ_ALL: "crm.customer_contact.read.all",
  CRM_CUSTOMER_CONTACT_READ_SINGLE: "crm.customer_contact.read.single",
  CRM_CUSTOMER_CONTACT_READ_AUDIT: "crm.customer_contact.read.audit",
  CRM_CUSTOMER_CONTACT_EXPORT: "crm.customer_contact.export",
  CRM_CUSTOMER_CONTACT_CREATE_SINGLE: "crm.customer_contact.create.single",
  CRM_CUSTOMER_CONTACT_CREATE_BULK: "crm.customer_contact.create.bulk",
  CRM_CUSTOMER_CONTACT_UPDATE_SINGLE: "crm.customer_contact.update.single",
  CRM_CUSTOMER_CONTACT_UPDATE_BULK: "crm.customer_contact.update.bulk",
  CRM_CUSTOMER_CONTACT_DELETE_SINGLE: "crm.customer_contact.delete.single",
  CRM_CUSTOMER_CONTACT_DELETE_BULK: "crm.customer_contact.delete.bulk",
  CRM_CUSTOMER_CONTACT_RESTORE_SINGLE: "crm.customer_contact.restore.single",
  CRM_CUSTOMER_CONTACT_RESTORE_BULK: "crm.customer_contact.restore.bulk",
  CRM_CUSTOMER_CONTACT_DUPLICATE_SINGLE: "crm.customer_contact.duplicate.single",
  CRM_CUSTOMER_CONTACT_DUPLICATE_BULK: "crm.customer_contact.duplicate.bulk",

  // --- crm.customer_consent ---
  CRM_CUSTOMER_CONSENT_READ_ALL: "crm.customer_consent.read.all",
  CRM_CUSTOMER_CONSENT_READ_SINGLE: "crm.customer_consent.read.single",
  CRM_CUSTOMER_CONSENT_READ_AUDIT: "crm.customer_consent.read.audit",
  CRM_CUSTOMER_CONSENT_EXPORT: "crm.customer_consent.export",
  CRM_CUSTOMER_CONSENT_CREATE_SINGLE: "crm.customer_consent.create.single",
  CRM_CUSTOMER_CONSENT_CREATE_BULK: "crm.customer_consent.create.bulk",
  CRM_CUSTOMER_CONSENT_UPDATE_SINGLE: "crm.customer_consent.update.single",
  CRM_CUSTOMER_CONSENT_UPDATE_BULK: "crm.customer_consent.update.bulk",
  CRM_CUSTOMER_CONSENT_DELETE_SINGLE: "crm.customer_consent.delete.single",
  CRM_CUSTOMER_CONSENT_DELETE_BULK: "crm.customer_consent.delete.bulk",
  CRM_CUSTOMER_CONSENT_RESTORE_SINGLE: "crm.customer_consent.restore.single",
  CRM_CUSTOMER_CONSENT_RESTORE_BULK: "crm.customer_consent.restore.bulk",
  CRM_CUSTOMER_CONSENT_DUPLICATE_SINGLE: "crm.customer_consent.duplicate.single",
  CRM_CUSTOMER_CONSENT_DUPLICATE_BULK: "crm.customer_consent.duplicate.bulk",

  // --- crm.customer_link ---
  CRM_CUSTOMER_LINK_READ_ALL: "crm.customer_link.read.all",
  CRM_CUSTOMER_LINK_READ_SINGLE: "crm.customer_link.read.single",
  CRM_CUSTOMER_LINK_READ_AUDIT: "crm.customer_link.read.audit",
  CRM_CUSTOMER_LINK_EXPORT: "crm.customer_link.export",
  CRM_CUSTOMER_LINK_CREATE_SINGLE: "crm.customer_link.create.single",
  CRM_CUSTOMER_LINK_CREATE_BULK: "crm.customer_link.create.bulk",
  CRM_CUSTOMER_LINK_UPDATE_SINGLE: "crm.customer_link.update.single",
  CRM_CUSTOMER_LINK_UPDATE_BULK: "crm.customer_link.update.bulk",
  CRM_CUSTOMER_LINK_DELETE_SINGLE: "crm.customer_link.delete.single",
  CRM_CUSTOMER_LINK_DELETE_BULK: "crm.customer_link.delete.bulk",
  CRM_CUSTOMER_LINK_RESTORE_SINGLE: "crm.customer_link.restore.single",
  CRM_CUSTOMER_LINK_RESTORE_BULK: "crm.customer_link.restore.bulk",
  CRM_CUSTOMER_LINK_DUPLICATE_SINGLE: "crm.customer_link.duplicate.single",
  CRM_CUSTOMER_LINK_DUPLICATE_BULK: "crm.customer_link.duplicate.bulk",

  // --- organization ---
  ORGANIZATION_READ_ALL: "organization.read.all",
  ORGANIZATION_READ_SINGLE: "organization.read.single",
  ORGANIZATION_READ_AUDIT: "organization.read.audit",
  ORGANIZATION_EXPORT: "organization.export",
  ORGANIZATION_CREATE_SINGLE: "organization.create.single",
  ORGANIZATION_CREATE_BULK: "organization.create.bulk",
  ORGANIZATION_UPDATE_SINGLE: "organization.update.single",
  ORGANIZATION_UPDATE_BULK: "organization.update.bulk",
  ORGANIZATION_DELETE_SINGLE: "organization.delete.single",
  ORGANIZATION_DELETE_BULK: "organization.delete.bulk",
  ORGANIZATION_RESTORE_SINGLE: "organization.restore.single",
  ORGANIZATION_RESTORE_BULK: "organization.restore.bulk",
  ORGANIZATION_DUPLICATE_SINGLE: "organization.duplicate.single",
  ORGANIZATION_DUPLICATE_BULK: "organization.duplicate.bulk",

  // --- role_mapping (admin) ---
  ROLE_MAPPING_READ_ALL: "role_mapping.read.all",
  ROLE_MAPPING_READ_SINGLE: "role_mapping.read.single",
  ROLE_MAPPING_READ_AUDIT: "role_mapping.read.audit",
  ROLE_MAPPING_EXPORT: "role_mapping.export",
  ROLE_MAPPING_CREATE_SINGLE: "role_mapping.create.single",
  ROLE_MAPPING_CREATE_BULK: "role_mapping.create.bulk",
  ROLE_MAPPING_UPDATE_SINGLE: "role_mapping.update.single",
  ROLE_MAPPING_UPDATE_BULK: "role_mapping.update.bulk",
  ROLE_MAPPING_DELETE_SINGLE: "role_mapping.delete.single",
  ROLE_MAPPING_DELETE_BULK: "role_mapping.delete.bulk",
  ROLE_MAPPING_RESTORE_SINGLE: "role_mapping.restore.single",
  ROLE_MAPPING_RESTORE_BULK: "role_mapping.restore.bulk",
  ROLE_MAPPING_DUPLICATE_SINGLE: "role_mapping.duplicate.single",
  ROLE_MAPPING_DUPLICATE_BULK: "role_mapping.duplicate.bulk",

  // --- translation (admin, per-module schemas via ?module= query param) ---
  TRANSLATION_READ_ALL: "translation.read.all",
  TRANSLATION_READ_SINGLE: "translation.read.single",
  TRANSLATION_READ_AUDIT: "translation.read.audit",
  TRANSLATION_EXPORT: "translation.export",
  TRANSLATION_CREATE_SINGLE: "translation.create.single",
  TRANSLATION_CREATE_BULK: "translation.create.bulk",
  TRANSLATION_UPDATE_SINGLE: "translation.update.single",
  TRANSLATION_UPDATE_BULK: "translation.update.bulk",
  TRANSLATION_DELETE_SINGLE: "translation.delete.single",
  TRANSLATION_DELETE_BULK: "translation.delete.bulk",
  TRANSLATION_RESTORE_SINGLE: "translation.restore.single",
  TRANSLATION_RESTORE_BULK: "translation.restore.bulk",
  TRANSLATION_DUPLICATE_SINGLE: "translation.duplicate.single",
  TRANSLATION_DUPLICATE_BULK: "translation.duplicate.bulk",

  // --- user_profile ---
  USER_PROFILE_READ_ALL: "user_profile.read.all",
  USER_PROFILE_READ_SINGLE: "user_profile.read.single",
  USER_PROFILE_READ_AUDIT: "user_profile.read.audit",
  USER_PROFILE_EXPORT: "user_profile.export",
  USER_PROFILE_CREATE_SINGLE: "user_profile.create.single",
  USER_PROFILE_CREATE_BULK: "user_profile.create.bulk",
  USER_PROFILE_UPDATE_SINGLE: "user_profile.update.single",
  USER_PROFILE_UPDATE_BULK: "user_profile.update.bulk",
  USER_PROFILE_DELETE_SINGLE: "user_profile.delete.single",
  USER_PROFILE_DELETE_BULK: "user_profile.delete.bulk",
  USER_PROFILE_RESTORE_SINGLE: "user_profile.restore.single",
  USER_PROFILE_RESTORE_BULK: "user_profile.restore.bulk",
  USER_PROFILE_DUPLICATE_SINGLE: "user_profile.duplicate.single",
  USER_PROFILE_DUPLICATE_BULK: "user_profile.duplicate.bulk",

  // --- emailsender.provider (microservice entity — module-prefixed scope) ---
  EMAILSENDER_PROVIDER_READ_ALL: "emailsender.provider.read.all",
  EMAILSENDER_PROVIDER_READ_SINGLE: "emailsender.provider.read.single",
  EMAILSENDER_PROVIDER_READ_AUDIT: "emailsender.provider.read.audit",
  EMAILSENDER_PROVIDER_EXPORT: "emailsender.provider.export",
  EMAILSENDER_PROVIDER_CREATE_SINGLE: "emailsender.provider.create.single",
  EMAILSENDER_PROVIDER_CREATE_BULK: "emailsender.provider.create.bulk",
  EMAILSENDER_PROVIDER_UPDATE_SINGLE: "emailsender.provider.update.single",
  EMAILSENDER_PROVIDER_UPDATE_BULK: "emailsender.provider.update.bulk",
  EMAILSENDER_PROVIDER_DELETE_SINGLE: "emailsender.provider.delete.single",
  EMAILSENDER_PROVIDER_DELETE_BULK: "emailsender.provider.delete.bulk",
  EMAILSENDER_PROVIDER_RESTORE_SINGLE: "emailsender.provider.restore.single",
  EMAILSENDER_PROVIDER_RESTORE_BULK: "emailsender.provider.restore.bulk",
  EMAILSENDER_PROVIDER_DUPLICATE_SINGLE: "emailsender.provider.duplicate.single",
  EMAILSENDER_PROVIDER_DUPLICATE_BULK: "emailsender.provider.duplicate.bulk",

  // --- emailsender.email_template (microservice entity — module-prefixed scope) ---
  EMAILSENDER_EMAIL_TEMPLATE_READ_ALL: "emailsender.email_template.read.all",
  EMAILSENDER_EMAIL_TEMPLATE_READ_SINGLE: "emailsender.email_template.read.single",
  EMAILSENDER_EMAIL_TEMPLATE_READ_AUDIT: "emailsender.email_template.read.audit",
  EMAILSENDER_EMAIL_TEMPLATE_EXPORT: "emailsender.email_template.export",
  EMAILSENDER_EMAIL_TEMPLATE_CREATE_SINGLE: "emailsender.email_template.create.single",
  EMAILSENDER_EMAIL_TEMPLATE_CREATE_BULK: "emailsender.email_template.create.bulk",
  EMAILSENDER_EMAIL_TEMPLATE_UPDATE_SINGLE: "emailsender.email_template.update.single",
  EMAILSENDER_EMAIL_TEMPLATE_UPDATE_BULK: "emailsender.email_template.update.bulk",
  EMAILSENDER_EMAIL_TEMPLATE_DELETE_SINGLE: "emailsender.email_template.delete.single",
  EMAILSENDER_EMAIL_TEMPLATE_DELETE_BULK: "emailsender.email_template.delete.bulk",
  EMAILSENDER_EMAIL_TEMPLATE_RESTORE_SINGLE: "emailsender.email_template.restore.single",
  EMAILSENDER_EMAIL_TEMPLATE_RESTORE_BULK: "emailsender.email_template.restore.bulk",
  EMAILSENDER_EMAIL_TEMPLATE_DUPLICATE_SINGLE: "emailsender.email_template.duplicate.single",
  EMAILSENDER_EMAIL_TEMPLATE_DUPLICATE_BULK: "emailsender.email_template.duplicate.bulk",

  // --- Action permissions (non-entity, module-scoped verbs) ---
  // Service action (Category-2 endpoint) — verb-form scope, qualifier-free
  // by grammar extension: a bare `{scope}.{action}` is legal only when
  // `action` is NOT a reserved entity op (read/create/update/delete/restore/
  // duplicate/export) — those always require a qualifier.
  EMAILSENDER_SEND: "emailsender.send",
  EMAILSENDER_LOG_CREATE_SINGLE: "emailsender.log.create.single",

  // --- kms action permissions (Category-2 verbs — feature-field-security-fle
  // piece 11 ratified family kms.rotate/initialize/recover/import; members
  // land with their milestone — M8 implements the genesis ceremony). ---
  KMS_INITIALIZE: "kms.initialize",


  // --- herald.provider (microservice entity — module-prefixed scope) ---
  HERALD_PROVIDER_READ_ALL: "herald.provider.read.all",
  HERALD_PROVIDER_READ_SINGLE: "herald.provider.read.single",
  HERALD_PROVIDER_READ_AUDIT: "herald.provider.read.audit",
  HERALD_PROVIDER_EXPORT: "herald.provider.export",
  HERALD_PROVIDER_CREATE_SINGLE: "herald.provider.create.single",
  HERALD_PROVIDER_CREATE_BULK: "herald.provider.create.bulk",
  HERALD_PROVIDER_UPDATE_SINGLE: "herald.provider.update.single",
  HERALD_PROVIDER_UPDATE_BULK: "herald.provider.update.bulk",
  HERALD_PROVIDER_DELETE_SINGLE: "herald.provider.delete.single",
  HERALD_PROVIDER_DELETE_BULK: "herald.provider.delete.bulk",
  HERALD_PROVIDER_RESTORE_SINGLE: "herald.provider.restore.single",
  HERALD_PROVIDER_RESTORE_BULK: "herald.provider.restore.bulk",
  HERALD_PROVIDER_DUPLICATE_SINGLE: "herald.provider.duplicate.single",
  HERALD_PROVIDER_DUPLICATE_BULK: "herald.provider.duplicate.bulk",

  // --- herald.email_template (microservice entity — module-prefixed scope) ---
  HERALD_EMAIL_TEMPLATE_READ_ALL: "herald.email_template.read.all",
  HERALD_EMAIL_TEMPLATE_READ_SINGLE: "herald.email_template.read.single",
  HERALD_EMAIL_TEMPLATE_READ_AUDIT: "herald.email_template.read.audit",
  HERALD_EMAIL_TEMPLATE_EXPORT: "herald.email_template.export",
  HERALD_EMAIL_TEMPLATE_CREATE_SINGLE: "herald.email_template.create.single",
  HERALD_EMAIL_TEMPLATE_CREATE_BULK: "herald.email_template.create.bulk",
  HERALD_EMAIL_TEMPLATE_UPDATE_SINGLE: "herald.email_template.update.single",
  HERALD_EMAIL_TEMPLATE_UPDATE_BULK: "herald.email_template.update.bulk",
  HERALD_EMAIL_TEMPLATE_DELETE_SINGLE: "herald.email_template.delete.single",
  HERALD_EMAIL_TEMPLATE_DELETE_BULK: "herald.email_template.delete.bulk",
  HERALD_EMAIL_TEMPLATE_RESTORE_SINGLE: "herald.email_template.restore.single",
  HERALD_EMAIL_TEMPLATE_RESTORE_BULK: "herald.email_template.restore.bulk",
  HERALD_EMAIL_TEMPLATE_DUPLICATE_SINGLE: "herald.email_template.duplicate.single",
  HERALD_EMAIL_TEMPLATE_DUPLICATE_BULK: "herald.email_template.duplicate.bulk",

  // --- herald notification_rule (S2 notification rules engine — arch-notification-system) ---
  HERALD_NOTIFICATION_RULE_READ_ALL: "herald.notification_rule.read.all",
  HERALD_NOTIFICATION_RULE_READ_SINGLE: "herald.notification_rule.read.single",
  HERALD_NOTIFICATION_RULE_READ_AUDIT: "herald.notification_rule.read.audit",
  HERALD_NOTIFICATION_RULE_EXPORT: "herald.notification_rule.export",
  HERALD_NOTIFICATION_RULE_CREATE_SINGLE: "herald.notification_rule.create.single",
  HERALD_NOTIFICATION_RULE_CREATE_BULK: "herald.notification_rule.create.bulk",
  HERALD_NOTIFICATION_RULE_UPDATE_SINGLE: "herald.notification_rule.update.single",
  HERALD_NOTIFICATION_RULE_UPDATE_BULK: "herald.notification_rule.update.bulk",
  HERALD_NOTIFICATION_RULE_DELETE_SINGLE: "herald.notification_rule.delete.single",
  HERALD_NOTIFICATION_RULE_DELETE_BULK: "herald.notification_rule.delete.bulk",
  HERALD_NOTIFICATION_RULE_RESTORE_SINGLE: "herald.notification_rule.restore.single",
  HERALD_NOTIFICATION_RULE_RESTORE_BULK: "herald.notification_rule.restore.bulk",
  HERALD_NOTIFICATION_RULE_DUPLICATE_SINGLE: "herald.notification_rule.duplicate.single",
  HERALD_NOTIFICATION_RULE_DUPLICATE_BULK: "herald.notification_rule.duplicate.bulk",

  // --- herald action permissions (Category-2 verbs — per-channel send grammar) ---
  HERALD_SEND_EMAIL: "herald.send.email",
  HERALD_LOG_CREATE_SINGLE: "herald.log.create.single",

  // --- storage action permissions (Category-2 verbs — arch-object-storage T3) ---
  STORAGE_UPLOAD: "storage.upload",
  STORAGE_DOWNLOAD: "storage.download",
  STORAGE_PUBLISH_ASSET: "storage.publish_asset",
  STORAGE_WITHDRAW_ASSET: "storage.withdraw_asset",
  STORAGE_SHARE: "storage.share",
  STORAGE_RETRY_SCAN: "storage.retry_scan",
  STORAGE_BYPASS_GOVERNANCE: "storage.bypass_governance",
  STORAGE_PURGE_QUARANTINE: "storage.purge_quarantine",

  // --- storage.* entity sets (arch-object-storage T3 — module-prefixed scope) ---
  // --- storage.namespace ---
  STORAGE_NAMESPACE_READ_ALL: "storage.namespace.read.all",
  STORAGE_NAMESPACE_READ_SINGLE: "storage.namespace.read.single",
  STORAGE_NAMESPACE_READ_AUDIT: "storage.namespace.read.audit",
  STORAGE_NAMESPACE_EXPORT: "storage.namespace.export",
  STORAGE_NAMESPACE_CREATE_SINGLE: "storage.namespace.create.single",
  STORAGE_NAMESPACE_CREATE_BULK: "storage.namespace.create.bulk",
  STORAGE_NAMESPACE_UPDATE_SINGLE: "storage.namespace.update.single",
  STORAGE_NAMESPACE_UPDATE_BULK: "storage.namespace.update.bulk",
  STORAGE_NAMESPACE_DELETE_SINGLE: "storage.namespace.delete.single",
  STORAGE_NAMESPACE_DELETE_BULK: "storage.namespace.delete.bulk",
  STORAGE_NAMESPACE_RESTORE_SINGLE: "storage.namespace.restore.single",
  STORAGE_NAMESPACE_RESTORE_BULK: "storage.namespace.restore.bulk",
  STORAGE_NAMESPACE_DUPLICATE_SINGLE: "storage.namespace.duplicate.single",
  STORAGE_NAMESPACE_DUPLICATE_BULK: "storage.namespace.duplicate.bulk",
  // --- storage.object ---
  STORAGE_OBJECT_READ_ALL: "storage.object.read.all",
  STORAGE_OBJECT_READ_SINGLE: "storage.object.read.single",
  STORAGE_OBJECT_READ_AUDIT: "storage.object.read.audit",
  STORAGE_OBJECT_EXPORT: "storage.object.export",
  STORAGE_OBJECT_CREATE_SINGLE: "storage.object.create.single",
  STORAGE_OBJECT_CREATE_BULK: "storage.object.create.bulk",
  STORAGE_OBJECT_UPDATE_SINGLE: "storage.object.update.single",
  STORAGE_OBJECT_UPDATE_BULK: "storage.object.update.bulk",
  STORAGE_OBJECT_DELETE_SINGLE: "storage.object.delete.single",
  STORAGE_OBJECT_DELETE_BULK: "storage.object.delete.bulk",
  STORAGE_OBJECT_RESTORE_SINGLE: "storage.object.restore.single",
  STORAGE_OBJECT_RESTORE_BULK: "storage.object.restore.bulk",
  STORAGE_OBJECT_DUPLICATE_SINGLE: "storage.object.duplicate.single",
  STORAGE_OBJECT_DUPLICATE_BULK: "storage.object.duplicate.bulk",
  // --- storage.object_version ---
  STORAGE_OBJECT_VERSION_READ_ALL: "storage.object_version.read.all",
  STORAGE_OBJECT_VERSION_READ_SINGLE: "storage.object_version.read.single",
  STORAGE_OBJECT_VERSION_READ_AUDIT: "storage.object_version.read.audit",
  STORAGE_OBJECT_VERSION_EXPORT: "storage.object_version.export",
  STORAGE_OBJECT_VERSION_CREATE_SINGLE: "storage.object_version.create.single",
  STORAGE_OBJECT_VERSION_CREATE_BULK: "storage.object_version.create.bulk",
  STORAGE_OBJECT_VERSION_UPDATE_SINGLE: "storage.object_version.update.single",
  STORAGE_OBJECT_VERSION_UPDATE_BULK: "storage.object_version.update.bulk",
  STORAGE_OBJECT_VERSION_DELETE_SINGLE: "storage.object_version.delete.single",
  STORAGE_OBJECT_VERSION_DELETE_BULK: "storage.object_version.delete.bulk",
  STORAGE_OBJECT_VERSION_RESTORE_SINGLE: "storage.object_version.restore.single",
  STORAGE_OBJECT_VERSION_RESTORE_BULK: "storage.object_version.restore.bulk",
  STORAGE_OBJECT_VERSION_DUPLICATE_SINGLE: "storage.object_version.duplicate.single",
  STORAGE_OBJECT_VERSION_DUPLICATE_BULK: "storage.object_version.duplicate.bulk",
  // --- storage.object_grant ---
  STORAGE_OBJECT_GRANT_READ_ALL: "storage.object_grant.read.all",
  STORAGE_OBJECT_GRANT_READ_SINGLE: "storage.object_grant.read.single",
  STORAGE_OBJECT_GRANT_READ_AUDIT: "storage.object_grant.read.audit",
  STORAGE_OBJECT_GRANT_EXPORT: "storage.object_grant.export",
  STORAGE_OBJECT_GRANT_CREATE_SINGLE: "storage.object_grant.create.single",
  STORAGE_OBJECT_GRANT_CREATE_BULK: "storage.object_grant.create.bulk",
  STORAGE_OBJECT_GRANT_UPDATE_SINGLE: "storage.object_grant.update.single",
  STORAGE_OBJECT_GRANT_UPDATE_BULK: "storage.object_grant.update.bulk",
  STORAGE_OBJECT_GRANT_DELETE_SINGLE: "storage.object_grant.delete.single",
  STORAGE_OBJECT_GRANT_DELETE_BULK: "storage.object_grant.delete.bulk",
  STORAGE_OBJECT_GRANT_RESTORE_SINGLE: "storage.object_grant.restore.single",
  STORAGE_OBJECT_GRANT_RESTORE_BULK: "storage.object_grant.restore.bulk",
  STORAGE_OBJECT_GRANT_DUPLICATE_SINGLE: "storage.object_grant.duplicate.single",
  STORAGE_OBJECT_GRANT_DUPLICATE_BULK: "storage.object_grant.duplicate.bulk",
  // --- storage.access_ticket ---
  STORAGE_ACCESS_TICKET_READ_ALL: "storage.access_ticket.read.all",
  STORAGE_ACCESS_TICKET_READ_SINGLE: "storage.access_ticket.read.single",
  STORAGE_ACCESS_TICKET_READ_AUDIT: "storage.access_ticket.read.audit",
  STORAGE_ACCESS_TICKET_EXPORT: "storage.access_ticket.export",
  STORAGE_ACCESS_TICKET_CREATE_SINGLE: "storage.access_ticket.create.single",
  STORAGE_ACCESS_TICKET_CREATE_BULK: "storage.access_ticket.create.bulk",
  STORAGE_ACCESS_TICKET_UPDATE_SINGLE: "storage.access_ticket.update.single",
  STORAGE_ACCESS_TICKET_UPDATE_BULK: "storage.access_ticket.update.bulk",
  STORAGE_ACCESS_TICKET_DELETE_SINGLE: "storage.access_ticket.delete.single",
  STORAGE_ACCESS_TICKET_DELETE_BULK: "storage.access_ticket.delete.bulk",
  STORAGE_ACCESS_TICKET_RESTORE_SINGLE: "storage.access_ticket.restore.single",
  STORAGE_ACCESS_TICKET_RESTORE_BULK: "storage.access_ticket.restore.bulk",
  STORAGE_ACCESS_TICKET_DUPLICATE_SINGLE: "storage.access_ticket.duplicate.single",
  STORAGE_ACCESS_TICKET_DUPLICATE_BULK: "storage.access_ticket.duplicate.bulk",
  // --- storage.scan_event ---
  STORAGE_SCAN_EVENT_READ_ALL: "storage.scan_event.read.all",
  STORAGE_SCAN_EVENT_READ_SINGLE: "storage.scan_event.read.single",
  STORAGE_SCAN_EVENT_READ_AUDIT: "storage.scan_event.read.audit",
  STORAGE_SCAN_EVENT_EXPORT: "storage.scan_event.export",
  STORAGE_SCAN_EVENT_CREATE_SINGLE: "storage.scan_event.create.single",
  STORAGE_SCAN_EVENT_CREATE_BULK: "storage.scan_event.create.bulk",
  STORAGE_SCAN_EVENT_UPDATE_SINGLE: "storage.scan_event.update.single",
  STORAGE_SCAN_EVENT_UPDATE_BULK: "storage.scan_event.update.bulk",
  STORAGE_SCAN_EVENT_DELETE_SINGLE: "storage.scan_event.delete.single",
  STORAGE_SCAN_EVENT_DELETE_BULK: "storage.scan_event.delete.bulk",
  STORAGE_SCAN_EVENT_RESTORE_SINGLE: "storage.scan_event.restore.single",
  STORAGE_SCAN_EVENT_RESTORE_BULK: "storage.scan_event.restore.bulk",
  STORAGE_SCAN_EVENT_DUPLICATE_SINGLE: "storage.scan_event.duplicate.single",
  STORAGE_SCAN_EVENT_DUPLICATE_BULK: "storage.scan_event.duplicate.bulk",
  // --- storage.quarantine_case ---
  STORAGE_QUARANTINE_CASE_READ_ALL: "storage.quarantine_case.read.all",
  STORAGE_QUARANTINE_CASE_READ_SINGLE: "storage.quarantine_case.read.single",
  STORAGE_QUARANTINE_CASE_READ_AUDIT: "storage.quarantine_case.read.audit",
  STORAGE_QUARANTINE_CASE_EXPORT: "storage.quarantine_case.export",
  STORAGE_QUARANTINE_CASE_CREATE_SINGLE: "storage.quarantine_case.create.single",
  STORAGE_QUARANTINE_CASE_CREATE_BULK: "storage.quarantine_case.create.bulk",
  STORAGE_QUARANTINE_CASE_UPDATE_SINGLE: "storage.quarantine_case.update.single",
  STORAGE_QUARANTINE_CASE_UPDATE_BULK: "storage.quarantine_case.update.bulk",
  STORAGE_QUARANTINE_CASE_DELETE_SINGLE: "storage.quarantine_case.delete.single",
  STORAGE_QUARANTINE_CASE_DELETE_BULK: "storage.quarantine_case.delete.bulk",
  STORAGE_QUARANTINE_CASE_RESTORE_SINGLE: "storage.quarantine_case.restore.single",
  STORAGE_QUARANTINE_CASE_RESTORE_BULK: "storage.quarantine_case.restore.bulk",
  STORAGE_QUARANTINE_CASE_DUPLICATE_SINGLE: "storage.quarantine_case.duplicate.single",
  STORAGE_QUARANTINE_CASE_DUPLICATE_BULK: "storage.quarantine_case.duplicate.bulk",
  // --- storage.public_asset ---
  STORAGE_PUBLIC_ASSET_READ_ALL: "storage.public_asset.read.all",
  STORAGE_PUBLIC_ASSET_READ_SINGLE: "storage.public_asset.read.single",
  STORAGE_PUBLIC_ASSET_READ_AUDIT: "storage.public_asset.read.audit",
  STORAGE_PUBLIC_ASSET_EXPORT: "storage.public_asset.export",
  STORAGE_PUBLIC_ASSET_CREATE_SINGLE: "storage.public_asset.create.single",
  STORAGE_PUBLIC_ASSET_CREATE_BULK: "storage.public_asset.create.bulk",
  STORAGE_PUBLIC_ASSET_UPDATE_SINGLE: "storage.public_asset.update.single",
  STORAGE_PUBLIC_ASSET_UPDATE_BULK: "storage.public_asset.update.bulk",
  STORAGE_PUBLIC_ASSET_DELETE_SINGLE: "storage.public_asset.delete.single",
  STORAGE_PUBLIC_ASSET_DELETE_BULK: "storage.public_asset.delete.bulk",
  STORAGE_PUBLIC_ASSET_RESTORE_SINGLE: "storage.public_asset.restore.single",
  STORAGE_PUBLIC_ASSET_RESTORE_BULK: "storage.public_asset.restore.bulk",
  STORAGE_PUBLIC_ASSET_DUPLICATE_SINGLE: "storage.public_asset.duplicate.single",
  STORAGE_PUBLIC_ASSET_DUPLICATE_BULK: "storage.public_asset.duplicate.bulk",
  // --- storage.notification_rule ---
  STORAGE_NOTIFICATION_RULE_READ_ALL: "storage.notification_rule.read.all",
  STORAGE_NOTIFICATION_RULE_READ_SINGLE: "storage.notification_rule.read.single",
  STORAGE_NOTIFICATION_RULE_READ_AUDIT: "storage.notification_rule.read.audit",
  STORAGE_NOTIFICATION_RULE_EXPORT: "storage.notification_rule.export",
  STORAGE_NOTIFICATION_RULE_CREATE_SINGLE: "storage.notification_rule.create.single",
  STORAGE_NOTIFICATION_RULE_CREATE_BULK: "storage.notification_rule.create.bulk",
  STORAGE_NOTIFICATION_RULE_UPDATE_SINGLE: "storage.notification_rule.update.single",
  STORAGE_NOTIFICATION_RULE_UPDATE_BULK: "storage.notification_rule.update.bulk",
  STORAGE_NOTIFICATION_RULE_DELETE_SINGLE: "storage.notification_rule.delete.single",
  STORAGE_NOTIFICATION_RULE_DELETE_BULK: "storage.notification_rule.delete.bulk",
  STORAGE_NOTIFICATION_RULE_RESTORE_SINGLE: "storage.notification_rule.restore.single",
  STORAGE_NOTIFICATION_RULE_RESTORE_BULK: "storage.notification_rule.restore.bulk",
  STORAGE_NOTIFICATION_RULE_DUPLICATE_SINGLE: "storage.notification_rule.duplicate.single",
  STORAGE_NOTIFICATION_RULE_DUPLICATE_BULK: "storage.notification_rule.duplicate.bulk",
  // --- storage.s3_credential ---
  STORAGE_S3_CREDENTIAL_READ_ALL: "storage.s3_credential.read.all",
  STORAGE_S3_CREDENTIAL_READ_SINGLE: "storage.s3_credential.read.single",
  STORAGE_S3_CREDENTIAL_READ_AUDIT: "storage.s3_credential.read.audit",
  STORAGE_S3_CREDENTIAL_EXPORT: "storage.s3_credential.export",
  STORAGE_S3_CREDENTIAL_CREATE_SINGLE: "storage.s3_credential.create.single",
  STORAGE_S3_CREDENTIAL_CREATE_BULK: "storage.s3_credential.create.bulk",
  STORAGE_S3_CREDENTIAL_UPDATE_SINGLE: "storage.s3_credential.update.single",
  STORAGE_S3_CREDENTIAL_UPDATE_BULK: "storage.s3_credential.update.bulk",
  STORAGE_S3_CREDENTIAL_DELETE_SINGLE: "storage.s3_credential.delete.single",
  STORAGE_S3_CREDENTIAL_DELETE_BULK: "storage.s3_credential.delete.bulk",
  STORAGE_S3_CREDENTIAL_RESTORE_SINGLE: "storage.s3_credential.restore.single",
  STORAGE_S3_CREDENTIAL_RESTORE_BULK: "storage.s3_credential.restore.bulk",
  STORAGE_S3_CREDENTIAL_DUPLICATE_SINGLE: "storage.s3_credential.duplicate.single",
  STORAGE_S3_CREDENTIAL_DUPLICATE_BULK: "storage.s3_credential.duplicate.bulk",
  // --- storage.multipart_upload ---
  STORAGE_MULTIPART_UPLOAD_READ_ALL: "storage.multipart_upload.read.all",
  STORAGE_MULTIPART_UPLOAD_READ_SINGLE: "storage.multipart_upload.read.single",
  STORAGE_MULTIPART_UPLOAD_READ_AUDIT: "storage.multipart_upload.read.audit",
  STORAGE_MULTIPART_UPLOAD_EXPORT: "storage.multipart_upload.export",
  STORAGE_MULTIPART_UPLOAD_CREATE_SINGLE: "storage.multipart_upload.create.single",
  STORAGE_MULTIPART_UPLOAD_CREATE_BULK: "storage.multipart_upload.create.bulk",
  STORAGE_MULTIPART_UPLOAD_UPDATE_SINGLE: "storage.multipart_upload.update.single",
  STORAGE_MULTIPART_UPLOAD_UPDATE_BULK: "storage.multipart_upload.update.bulk",
  STORAGE_MULTIPART_UPLOAD_DELETE_SINGLE: "storage.multipart_upload.delete.single",
  STORAGE_MULTIPART_UPLOAD_DELETE_BULK: "storage.multipart_upload.delete.bulk",
  STORAGE_MULTIPART_UPLOAD_RESTORE_SINGLE: "storage.multipart_upload.restore.single",
  STORAGE_MULTIPART_UPLOAD_RESTORE_BULK: "storage.multipart_upload.restore.bulk",
  STORAGE_MULTIPART_UPLOAD_DUPLICATE_SINGLE: "storage.multipart_upload.duplicate.single",
  STORAGE_MULTIPART_UPLOAD_DUPLICATE_BULK: "storage.multipart_upload.duplicate.bulk",
} as const;

export type Permission = (typeof Permission)[keyof typeof Permission];

/**
 * `true` when the given permission is a sentinel (PUBLIC / AUTHENTICATED_USER /
 * AUTHENTICATED_ADMIN) handled directly by the rbac middleware rather than by
 * role expansion.
 */
export function isPermissionSentinel(p: string): boolean {
  return (
    p === Permission.PUBLIC ||
    p === Permission.AUTHENTICATED_USER ||
    p === Permission.AUTHENTICATED_ADMIN
  );
}

/**
 * Returns all non-sentinel permission strings (i.e. the real RBAC permissions,
 * excluding PUBLIC / AUTHENTICATED_USER / AUTHENTICATED_ADMIN).
 * Used by the BE to build the permissions catalog for the FE role-management UI.
 */
export function listNonSentinelPermissions(): string[] {
  return Object.values(Permission).filter((p) => !isPermissionSentinel(p));
}

/**
 * Convert a wildcard pattern to a regex for matching.
 * Supports * wildcard only (no ? or character classes for simplicity).
 * Example: "customer.read.*" → /^customer\.read\..*$/
 */
function wildcardToRegex(pattern: string): RegExp {
  const escaped = pattern.replace(/[.+?^${}()|[\]\\]/g, "\\$&");
  const wildcardPattern = escaped.replace(/\*/g, ".*");
  return new RegExp(`^${wildcardPattern}$`);
}

/**
 * Check if a permission string matches a pattern (supports * wildcard).
 * @param pattern - Pattern with optional * wildcard (e.g., "customer.read.*")
 * @param permission - Permission string to match (e.g., "customer.read.single")
 * @returns true if permission matches pattern
 */
export function matchesWildcard(pattern: string, permission: string): boolean {
  if (!pattern.includes("*")) {
    // No wildcard - exact match
    return pattern === permission;
  }
  const regex = wildcardToRegex(pattern);
  return regex.test(permission);
}

/**
 * Check if a permission is granted given a set of user permissions.
 * Supports wildcard patterns in user permissions.
 * @param userPermissions - Set of permissions granted to user (may contain wildcards)
 * @param requiredPermission - Permission required by the endpoint
 * @returns true if permission is granted
 */
export function isPermissionGranted(userPermissions: Set<string>, requiredPermission: string): boolean {
  // Check exact match first (fast path)
  if (userPermissions.has(requiredPermission)) {
    return true;
  }

  // Check wildcard patterns
  for (const userPerm of userPermissions) {
    if (userPerm.includes("*") && matchesWildcard(userPerm, requiredPermission)) {
      return true;
    }
  }

  return false;
}

/**
 * Expand a list of role names into patterns and admin status.
 * This function queries the `role_mappings` table to resolve roles to permissions.
 * Roles marked with `is_admin=true` bypass all permission checks.
 *
 * @param roles - Role names from the IDP (as extracted from JWT via roles_path)
 * @param getRoleMappingFn - Function that returns the mapping for a specific role
 * @returns Object with patterns array and isAdmin flag
 */
export async function expandPermissions(
  roles: readonly string[],
  getRoleMappingFn: (role: string) => Promise<{ permissions: string[]; is_admin: boolean } | null>,
): Promise<{ patterns: string[]; isAdmin: boolean }> {
  const patterns = new Set<string>();
  let isAdmin = false;

  for (const r of roles) {
    const mapping = await getRoleMappingFn(r);
    if (!mapping) continue;

    // If any role is admin, set isAdmin flag
    if (mapping.is_admin) {
      isAdmin = true;
    }

    // Add all patterns from this role (ignored if isAdmin=true, but we collect them anyway)
    for (const p of mapping.permissions) patterns.add(p);
  }

  return { patterns: Array.from(patterns), isAdmin };
}

/**
 * Dynamic fieldsecurity permission leaf shape —
 * `fieldsecurity.{entity}.{column}.{read|export}`.
 *
 * The family is census-derived at runtime (never enum members): this helper
 * is the closed grammar gate used by convention/validation surfaces.
 */
export function isFieldsecurityPermission(value: string): boolean {
  const parts = value.split(".");
  if (parts.length !== 4) return false;
  const [root, entity, column, axis] = parts;
  const apiName = /^[a-z][a-z0-9_]*$/;
  return root === "fieldsecurity"
    && apiName.test(entity)
    && apiName.test(column)
    && (axis === "read" || axis === "export");
}
