import { SlashCommandWithSource } from "../..";

/**
 * The single `/recipe` slash command: `/recipe <name> key=value ...`.
 *
 * Registering it does not read or run any recipe. Recipes are only listed
 * and rendered after the user explicitly invokes the command (GUI
 * renderSlashCommand), so opening a workspace with .continue/recipes can
 * never auto-execute anything.
 * Design adapted from aaif-goose/goose (Apache-2.0) recipe slash commands.
 */
export const recipeSlashCommand: SlashCommandWithSource = {
  name: "recipe",
  description:
    "Launch a recipe by name: /recipe <name> key=value ... (from ~/.continue/recipes or workspace .continue/recipes)",
  prompt: "",
  source: "recipe",
};
