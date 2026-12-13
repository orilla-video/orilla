export const roleNames = {
  admin: "Administrator",
  member: "Member",
  viewer: "Read-only",
};
export const date = (value: string) =>
  new Intl.DateTimeFormat("en-US", {
    dateStyle: "medium",
    timeStyle: "short",
  }).format(new Date(value));
