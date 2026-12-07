// Generated from the former PostgreSQL implementation's signatures. Public contract (types only) of service.


export interface Api {
  listNotifications(userId: string, organizationId?: string): Promise<{
    items: {
        type: string;
        link: string | null;
        id: string;
        createdAt: Date;
        userId: string;
        title: string;
        body: string | null;
        readAt: Date | null;
    }[];
    unread: number;
}>;
  markAllRead(userId: string, organizationId?: string): Promise<void>;
}
