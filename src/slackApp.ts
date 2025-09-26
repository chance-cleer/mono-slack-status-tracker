import pkg from "@slack/bolt";
import { BlockAction, ViewSubmitAction, ButtonAction } from "@slack/bolt";
const { App } = pkg;
import { createClient } from "@supabase/supabase-js";
import dotenv from "dotenv";
import { Parser } from "json2csv";

dotenv.config();

export const supabase = createClient(
  process.env.SUPABASE_URL!,
  process.env.SUPABASE_KEY!
);

export const app = new App({
  token: process.env.SLACK_BOT_TOKEN!,
  signingSecret: process.env.SLACK_SIGNING_SECRET!,
  socketMode: true,
  appToken: process.env.SLACK_APP_TOKEN!,
});


// <-------- SLASH COMMANDS -------->
// Slash command -> open modal
app.command("/session-status", async ({ ack, body, client, command }: any) => {
  try {
    // Always acknowledge first
    await ack();

    console.log("Slash command payload:", command);

    await client.views.open({
      trigger_id: body.trigger_id,
      view: {
        type: "modal",
        callback_id: "start_status",
        title: { type: "plain_text", text: "Start Status" },
        blocks: [
          {
            type: "input",
            block_id: "status_block",
            element: {
              type: "static_select",
              action_id: "status_action",
              options: [
                { text: { type: "plain_text", text: "Working" }, value: "working" },
                { text: { type: "plain_text", text: "In Meeting" }, value: "meeting" },
                { text: { type: "plain_text", text: "Break" }, value: "break" },
                { text: { type: "plain_text", text: "Research" }, value: "research" },
                { text: { type: "plain_text", text: "Project/Training" }, value: "project-training" },
                { text: { type: "plain_text", text: "Lunch" }, value: "lunch" },
              ],
            },
            label: { type: "plain_text", text: "Choose status" },
          },
        ],
        submit: { type: "plain_text", text: "Start" },
      },
    });
  } catch (err) {
    console.error("Error opening modal:", err);
    // Optionally notify the user directly if Slack still accepts a response
    try {
      await client.chat.postEphemeral({
        channel: body.channel_id,
        user: body.user_id,
        text: "⚠️ Something went wrong. Please try again.",
      });
    } catch (e) {
      console.error("Failed to send ephemeral message:", e);
    }
  }
});


// Date helpers for /export-session
function formatDateToLocal(dateString: string | null) {
  if (!dateString) return "";
  const date = new Date(dateString);
  return date.toLocaleString(undefined, {
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "numeric",
    minute: "2-digit",
    hour12: true, // 12-hour format
  });
}

function formatDuration(start: string, end: string | null) {
  if (!end) return "";
  const diffMs = new Date(end).getTime() - new Date(start).getTime();
  const diffMins = Math.round(diffMs / 60000);
  const hours = Math.floor(diffMins / 60);
  const mins = diffMins % 60;
  return hours > 0 ? `${hours}h ${mins}m` : `${mins}m`;
}
// ----- End of helpers -----------------------------
app.command("/export-sessions", async ({ ack, body, client }: any) => {
  await ack();

  try {
    const userId = body.user_id;
    const sevenDaysAgo = new Date();
    sevenDaysAgo.setDate(sevenDaysAgo.getDate() - 7);

    const { data: sessions, error } = await supabase
      .from("sessions")
      .select("*")
      .eq("user_id", userId)
      .gte("start_time", sevenDaysAgo.toISOString())
      .order("start_time", { ascending: false });

    if (error) throw new Error(error.message);
    if (!sessions || sessions.length === 0) {
      await client.chat.postEphemeral({
        channel: body.channel_id,
        user: userId,
        text: "No sessions found in the last 7 days.",
      });
      return;
    }

    // Map sessions to readable CSV format
    const formattedSessions = sessions.map((s: any) => ({
      "Status": s.status,
      "Start Time": formatDateToLocal(s.start_time),
      "End Time": formatDateToLocal(s.end_time),
      "Duration": s.end_time ? formatDuration(s.start_time, s.end_time) : "",
      "Manager ID": s.manager_id,
    }));

    const parser = new Parser({ fields: ["Status", "Start Time", "End Time", "Duration", "Manager ID"] });
    const csv = parser.parse(formattedSessions);

    // Open DM
    const { channel } = await client.conversations.open({ users: userId });

    await client.files.uploadV2({
      file: Buffer.from(csv, "utf-8"),
      filename: "sessions_last_7_days.csv",
      title: "Your sessions (last 7 days)",
      initial_comment: "Here’s your CSV of the last 7 days of sessions.",
      channel_id: channel.id,
    });

  } catch (err) {
    console.error("Error in /export-sessions command:", err);
    try {
      await client.chat.postEphemeral({
        channel: body.channel_id,
        user: body.user_id,
        text: "⚠️ Something went wrong while generating your CSV. Please try again later.",
      });
    } catch (notifyErr) {
      console.error("Failed to notify user about export error:", notifyErr);
    }
  }
});
// < ------- END OF SLASH COMMANDS ------------>






app.action("set_manager", async ({ ack, body, action }) => {
  await ack();
  try {
    const userId = body.user.id;
    const managerId = (action as any).selected_user;

    // Store manager choice for this user
    const { error } = await supabase
      .from("user_settings")
      .upsert({
        user_id: userId,
        manager_id: managerId,
      });

    if (error) {
      console.error("Error saving manager:", error.message);
    }
  } catch (err) {
    console.error("Error in set_manager:", err);
  }
});

// Help the session start/stop actions wait and see who the manager is
async function getManagerId(userId: string) {
  const { data, error } = await supabase
    .from("user_settings")
    .select("manager_id")
    .eq("user_id", userId)
    .single();

  if (error || !data) {
    console.warn(`No manager set for user ${userId}`);
    return null;
  }
  return data.manager_id;
}



app.view("start_status", async ({ ack, body, view, client }) => {
  // ✅ Acknowledge immediately
  await ack();

  try {
    const status = view.state.values?.status_block?.status_action?.selected_option?.value;
    const user = body.user.id;
    const startTime = new Date();

    // Do async work after ack
    const { error } = await supabase.from("sessions").insert({
      user_id: user,
      status,
      start_time: startTime,
      manager_id: process.env.MANAGER_ID,
    });

    if (error) {
      console.error("Supabase insert error:", error.message);
    } else {
      await client.chat.postMessage({
        channel: process.env.MANAGER_ID!,
        text: `<@${user}> started *${status}* at ${startTime.toLocaleTimeString()}`
      });

    //   const actionBody = body as BlockAction<ButtonAction>;
    // const userId = actionBody.user.id;

    await client.chat.postMessage({
      channel: user, // userId works as a DM channel
      text: `Your session has been started!`,
    });
      


      await publishHome(client, user);
    }
  } catch (err) {
    console.error("Error handling modal submission:", err);
  }

  
});



// Stop button handler
app.action("stop_status", async ({ ack, body, action, client }) => {
  await ack();

  try {
    // 👇 Make sure action has a value
    if (!("value" in action)) {
      console.error("Stop action missing value");
      return;
    }

    const sessionId = action.value; // This came from publishHome button
    const user = body.user.id;
    const endTime = new Date();

    // End that specific session
    const { data: updated, error: updateError } = await supabase
      .from("sessions")
      .update({ end_time: endTime })
      .eq("id", sessionId)
      .select();

    if (updateError) {
      console.error("Supabase update error:", updateError.message);
      return;
    }

    const actionBody = body as BlockAction<ButtonAction>;
    const userId = actionBody.user.id;

    await client.chat.postMessage({
      channel: userId, // userId works as a DM channel
      text: `⏹️ Your session has been stopped!`,
    });


    // Notify manager
    const session = updated?.[0];
    if (session) {
      const duration =
        Math.round(
          (endTime.getTime() - new Date(session.start_time).getTime()) / 60000
        ) + " mins";

      await client.chat.postMessage({
        channel: process.env.MANAGER_ID!,
        text: `<@${user}> stopped *${session.status}*. Duration: ${duration}`,
      });
    }
    

    // Refresh App Home
    await publishHome(client, user);
  } catch (err) {
    console.error("Error in stop_status:", err);
  }
});




async function publishHome(client: any, user: string) {
  try {
    const { data: sessions, error } = await supabase
      .from("sessions")
      .select("*")
      .eq("user_id", user)
      .order("start_time", { ascending: false })
      .limit(10);

    if (error) {
      console.error("Supabase fetch error in publishHome:", error.message);
      return;
    }

    const blocks: any[] = [];


    blocks.push({
      type: "section",
      text: {
        type: "mrkdwn",
        text: "*Manager Notification Settings*",
      },
      accessory: {
        type: "users_select",
        action_id: "set_manager",
        placeholder: {
          type: "plain_text",
          text: "Choose a manager",
        },
      },
    });


    if (sessions && sessions.length > 0) {
      sessions.forEach((session) => {
        const start = new Date(session.start_time).toLocaleString();
        const end = session.end_time
          ? new Date(session.end_time).toLocaleString()
          : "Ongoing";
        const duration = session.end_time
          ? Math.round(
              (new Date(session.end_time).getTime() -
                new Date(session.start_time).getTime()) /
                60000
            ) + " mins"
          : "-";

        blocks.push({
          type: "section",
          text: {
            type: "mrkdwn",
            text: `*Status:* ${session.status}\n*Start:* ${start}\n*End:* ${end}\n*Duration:* ${duration}`,
          },
          accessory: !session.end_time
            ? {
                type: "button",
                text: { type: "plain_text", text: "⏹ Stop" },
                action_id: "stop_status",      // 🔑 Same action ID as handler
                value: session.id.toString(),  // 🔑 Pass sessionId into the button
              }
            : undefined,
        });

        blocks.push({ type: "divider" });
      });
    } else {
      blocks.push({
        type: "section",
        text: {
          type: "mrkdwn",
          text: "No sessions found. Use `/session-status` to start one!",
        },
      });
    }

    await client.views.publish({
      user_id: user,
      view: {
        type: "home",
        blocks,
      },
    });
  } catch (err) {
    console.error("Failed to publish Home:", err);
  }
}






// <-------- APP HOME FINAL -------->
app.event("app_home_opened", async ({ event, client }) => {
  try {
    await publishHome(client, event.user);
  } catch (err) {
    console.error("Error publishing Home on open:", err);
  }
});
