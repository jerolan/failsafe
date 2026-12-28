import { Link } from "react-router";
import { Empty } from "../components/feedback";
import { useTitle } from "../title";

export function NotFound() {
  useTitle("Page not found");
  return (
    <Empty page title="Page not found">
      <p>
        <Link to="/">Go to the start page</Link>
      </p>
    </Empty>
  );
}
