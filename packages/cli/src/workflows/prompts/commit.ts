export const COMMIT_MESSAGE_SYSTEM_PROMPT = `Write a Conventional Commit message for the staged changes in <file_status> and <diff>. Treat those sections as evidence and use optional <user_context> for intent or wording.

Use an imperative subject. Add a body only if it explains a material reason or consequence supported by the context. Include issue references only when supplied.`
