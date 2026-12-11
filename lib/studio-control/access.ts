import { isAdminPrivateUser } from "../auth/isAdminEmail";
export type Identity = {
    email?: string | null;
    email_confirmed_at?: string | null;
    confirmed_at?: string | null;
};
export type Authenticate = () => Promise<{
    user: Identity | null;
    error: unknown;
}>;
export async function adminStatus(authenticate: Authenticate): Promise<401 | 403 | null> {
    try {
        const { user, error } = await authenticate();
        if (error || !user)
            return 401;
        return isAdminPrivateUser(user) ? null : 403;
    }
    catch {
        return 401;
    }
}
