export const NOTIFICATIONS_QUEUE = 'notifications';

export type NotificationJob = {
  notificationId: string;
  forceFail?: boolean;
};
