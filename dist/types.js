/** The columns of the board, left to right. */
export const COLUMNS = ["todo", "in_progress", "review", "done"];
export const COLUMN_TITLES = {
    todo: "To do",
    in_progress: "In progress",
    review: "Review",
    done: "Done",
};
export const CAPABILITIES = ["edit", "run", "web"];
/** The Claude Code tools each capability covers. */
export const CAPABILITY_TOOLS = {
    edit: ["Edit", "Write", "MultiEdit", "NotebookEdit"],
    run: ["Bash"],
    web: ["WebFetch", "WebSearch"],
};
