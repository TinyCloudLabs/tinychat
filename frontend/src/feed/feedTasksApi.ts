import { feedTaskCommand, feedTasksView } from "@tinyboilerplate/core";
import { privateFeedRequest } from "./privateFeedRequest";

export const requestFeedTasks = privateFeedRequest("feed-tasks", feedTaskCommand, feedTasksView);
export type FeedTasksRequest = typeof requestFeedTasks;
