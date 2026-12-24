const UUID_SHAPE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * An outlet's web address must never look like an outlet ID. IDs are public, and several places accept "slug or ID": an outlet whose slug
 * is another restaurant's ID would be mistaken for that restaurant.
 */
export const isUuidShaped = (value: string): boolean => UUID_SHAPE.test(value);
export const UUID_SLUG_MESSAGE = 'This outlet link is reserved. Choose a link made from your restaurant name';
