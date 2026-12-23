from sqlalchemy import Column, DateTime, ForeignKey, Integer, String, UniqueConstraint
from models.database import Base, utc_now


class PushSubscription(Base):
    __tablename__ = "push_subscriptions"

    id = Column(Integer, primary_key=True, index=True)
    user_id = Column(Integer, ForeignKey("users.id", ondelete="CASCADE"), nullable=False, index=True)
    endpoint = Column(String, unique=True, nullable=False)
    p256dh = Column(String, nullable=False)
    auth = Column(String, nullable=False)
    created_at = Column(DateTime, default=utc_now)


class HeldPush(Base):
    """A notification that came up during quiet hours, waiting to be sent.

    One per subject (`tag`): a newer one replaces the older, so the morning
    brings the latest word on each thing and not a night of repeats.
    """

    __tablename__ = "held_pushes"
    __table_args__ = (UniqueConstraint("user_id", "tag", name="uq_held_push_user_tag"),)

    id = Column(Integer, primary_key=True, index=True)
    user_id = Column(Integer, ForeignKey("users.id", ondelete="CASCADE"), nullable=False)
    tag = Column(String(120), nullable=False)
    title = Column(String(300), nullable=False)
    body = Column(String(1000), nullable=False)
    url = Column(String(300), nullable=False)
    created_at = Column(DateTime, default=utc_now)
