// One operation can include token inspection, pagination, upload and/or send.
// The authenticated HTTP route leaves time for IAM and durable result writes.
export const CLOUD_WHATSAPP_OPERATION_TIMEOUT_MS = 30_000;
export const CLOUD_WHATSAPP_MANAGEMENT_TIMEOUT_MS = 45_000;
