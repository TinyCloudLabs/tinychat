import { feedPostCommand, feedPostsView } from "@tinyboilerplate/core";
import { privateFeedRequest } from "./privateFeedRequest";

export const requestFeedPosts = privateFeedRequest("feed-posts", feedPostCommand, feedPostsView);
export type FeedPostsRequest = typeof requestFeedPosts;
